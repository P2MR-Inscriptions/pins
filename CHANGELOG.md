<!-- SPDX-License-Identifier: Apache-2.0 -->

# Changelog

This file records the reference tools and the repository layout. Specification edits are in [docs/specs/CHANGELOG.md](docs/specs/CHANGELOG.md).

## 1.2.0 - 2026-12-03

Tools 1.2.0: the inscriber writes `pins-collection/2` collections. The specifications stay 1.1.0 and the explorer stays 1.1.0. The protocol, the `stateHash` and every existing collection read as before.

- Inscriber: `root`, `plan`, `sign` and `preflight` take `--dir` and write a `pins-collection/2` collection (PINS-5 §3.1) from a folder of files of any type, with no sale. Each item keeps its exact bytes and its own content type, which comes only from a precise allowlisted signature in the bytes, never from the file name or a default; a file the bytes do not identify stops the command until `--content-types` names a well-formed MIME type, and a given type that contradicts a known signature is refused. ISO-BMFF files (`ftyp`) are classified only from an explicit brand allowlist (AVIF, HEIC, HEIF, known MP4 brands, QuickTime); an unknown brand is not assumed to be `video/mp4`. M4A and M4B are `audio/mp4`, and an MP3 needs a valid frame header with a second frame where the first ends. An item too large for one reveal is refused before planning with the file, its size and the limit; there is no limit on the total size of a collection. The folder is listed and each file read on its own and read again at each step, so no step holds the whole folder in memory. A `pins-collection/2` plan is a folder: a manifest without item bytes, and after `sign` one file per signed transaction. `sign` rebuilds the plan from the folder before signing, signs in parallel threads (`--jobs`) and resumes after a stop; `preflight` reads the signed files one at a time and replays them through the reference indexer one block each; `broadcast` sends a plan folder with many reveals per block (the genesis alone first, then the items in number order) and is safe to rerun. A plan that one fan-out cannot pay chains fan-outs.
- Inscriber: `broadcast` accepts the launch marker `pins` on testnet4, where PINS-2 activates at height 0 and the indexer and the PINS Hub use it. `--confirm-network testnet4` is still required. `--collection-json` gives the genesis body when the folder has none, and `--cover <n>` writes the display hint `"cover": n` into `collection.json`, which is otherwise unchanged. `plan` and `preflight` run the plan through the reference indexer offline and require every item to be authentic. `close` and `preflight --record close` take a `pins-collection/2` profile. The new code is `packages/inscriber/collection-v2.ts` and `packages/inscriber/plan-dir.ts`. Nothing changes for `pins-collection/1`.
- Inscriber: `root`, `assign`, `plan`, `sign` and `preflight` with `--zip` refuse a profile whose schema is `pins-collection/2`. Before, such a profile with an `itemType` gave a genesis map of neither schema.
- Documents: the inscriber guide describes `--dir`, and the regtest guide inscribes a GIF, a WebP and a PNG as a `pins-collection/2` collection, closes it and reads it with the indexer (section 6.1).
- Explorer: the development mock indexer (`explorer/dev/mock-indexer.ts`) reports the standard versions of the reference indexer (PINS-4 and PINS-5 1.1.0), read from `packages/protocol/index.mjs`. The explorer package does not change.
- Documents: the collision record (`docs/specs/collision-check.md`), `CONTRIBUTING.md` and the terminology check name the other envelope format on Qbit by its items, qscriptions, and its marker by its bytes. Wording only: no scan result changes.

## 1.1.0 - 2026-12-02

Tools and explorer 1.1.0. The specifications are 1.1.0 too: PINS-4 and PINS-5 changed, the others did not (`docs/specs/CHANGELOG.md`). The protocol, the `stateHash` and every existing collection read as before.

- Indexer: reads a `pins-collection/2` genesis (PINS-5 §3.1) when it is started with `--schema pins-collection/2`, on every network. Each piece of such a collection reports its own `contentType`, and the collection reports `schema` in place of `itemType`. With the default schema nothing changes, and `/collection` answers as before. `leafHashV2` and `leafFromDigestsV2` in `packages/protocol/merkle.mjs` compute the leaf of PINS-5 §5.4.
- Explorer: a piece of a `pins-collection/2` collection is shown by its own content type, like any P2MR Inscription.
- Indexer, inscriber: `indexer-run` and `price` accept `--schema pins-collection/2` on mainnet, as the `--help` of the indexer already said. Any other schema is a rehearsal mask, and mainnet still refuses it. `isMainnetCollectionSchema` in `packages/inscriber/price.ts` names the two.
- Documents: the README, `SECURITY.md`, the launch guide, the specifications README and the `/status` example say that the specifications are 1.1.0. `SECURITY.md` lists `1.1.x` as supported.
- Documents: a guide from a clone to a first P2MR Inscription, on regtest and then on mainnet, seen in the reference explorer (`docs/guides/FIRST-INSCRIPTION.md`). The pinned versions are read again: `@qbit-oss/protocol` 0.1.2, Qbit Wallet v1.0.12, qbit-explorer v1.2.1 and the PINS button on `mempool.qbit.org`, with what Qbit Wallet v1.0.12 can and cannot do with a P2MR Inscription. Qbit Wallet signs `0x83` from v1.0.10 on, which the sale and regtest guides now say.

## 1.0.1 - 2026-11-16

- Indexer: lists, owner and output queries, and the collection records read from a SQLite index (number, owner, location, issuer, created height). The in-memory map holds only the working set of a reorganisation. Bodies stay in the database and are read on demand. The state hash is still the PINS-2 SHA-256 of the whole preimage at every block; unchanged line bytes are reused so the text is not re-encoded. That full digest is a known per-block cost and cannot be bounded without changing the digest. Answers for the existing routes are unchanged when the optional query keys (`sort=latest`, `txid`, `locTxid`, `createdHeight`, `number`) are omitted.
- Explorer: a preview of the latest 1000 P2MR Inscriptions is kept, not a snapshot of the whole list. Detail, content, address, transaction and block views query the indexer as they are requested. `MAX_INSCRIPTIONS` still caps the collection piece list.

- Indexer: first sync fetches `getblock` verbosity 0 (raw bytes) and reads prevouts from outputs already stored; a block that spends an unknown output is fetched again at verbosity 3 (exact 8-decimal amounts, no float, no `getrawtransaction` fallback). A bounded window of later blocks is prefetched (default 8, `--prefetch` / `PINS_PREFETCH`) and applied in height order. Catch-up writes blocks in bounded SQLite transactions (default 64, atomic per batch, resumes from the last committed tip after a crash). A throttled progress line on stderr reports the catch-up percent from the start height, not from height 0. The state hash of each committed block is still the PINS-2 digest and is still stored per block; unchanged P2MR Inscription lines are reused as bytes so catch-up does not re-encode the whole set. A pruned node may not have undo data.

- Documents: a complete mainnet indexer example with a cookie login, a first-sync note (the HTTP API does not listen until catch-up finishes), the Node SQLite warning, how to copy a Qbit data directory, and a deploy guide (`docs/guides/DEPLOY.md`) with systemd units, a reverse-proxy example, LAN firewall advice, and an SSH tunnel.
- Explorer: default `RATE_PER_MINUTE` is 2000 and `MAX_CONCURRENCY` is 128, so a 104-image gallery page stays under the limits. Failed content previews are retried with backoff and honour `Retry-After`.
- Indexer, inscriber and sale tools: an amount that Qbit Core returns (`value`, `amount`, `fee`) is read as exact bits. The 8-decimal text is kept as text, and a JSON number is accepted only when it names exactly one 8-decimal amount. Funding preflight and the regtest trade no longer round through a float.
- Explorer: the search box takes the global P2MR Inscription number (`7`, `#7`, `10,001`, `Pins #7`, `P2MR Inscription #7`), an id, a transaction id, an address, or a block. It no longer searches by a collection's own item number.
- Documents: the indexer does not need `-txindex`. It reads blocks with `getblock` and needs a node that is not pruned. The inscriber and the explorer's transaction page read a confirmed transaction with `getrawtransaction`, which needs `-txindex`. "Private test chain" is now "local test chain", and the Flatbits example, the explorer README and the explorer guide describe the two number series and the search.

## 1.0.0

First public release of the PINS reference tools and specifications.

- Specifications PINS-1 to PINS-6 under `docs/specs/` (CC0-1.0), version 1.0.0, with test vectors and a record of regtest runs.
- Indexer (`packages/indexer`): follows a local Qbit Core v1.0.1 node, applies PINS-1 to PINS-3, serves a read-only API on `127.0.0.1`, and publishes a `stateHash` (PINS-2 §4.4) per tip. Bodies are read from SQLite on demand. Blocks apply atomically and reorganisations are undone from the stored undo log.
- Inscriber (`packages/inscriber`): fourteen commands (`keygen`, `address`, `utxo`, `root`, `assign`, `plan`, `sign`, `broadcast`, `preflight`, `price`, `unsold-address`, `sale-reveal`, `unsold-transfer`, `close`) with full `--help`. The last four close a sale and a collection (PINS-5 §7 and §8.5): the unsold-address commitment, the sale reveal, the transfer of the unsold items as unsigned PSBTs, and the closing P2MR Inscription. `preflight --record` checks the three records before `broadcast`. The sale guide shows how to pay the plain fee coins of the transfer and how to confirm with the indexer that none carries a P2MR Inscription. Single P2MR Inscriptions (`--single`), collections with and without a sale commitment, an offline signer, encrypted keyfiles (scrypt N=2^17).
- Node login: cookie or user and password, read for every call, in the indexer, the inscriber, the trade example and the explorer (`docs/guides/NODE-LOGIN.md`).
- Sale library (`packages/sale`): builds and checks `0x83` PSBT trades (PINS-6).
- Explorer (`explorer/`, version 1.0.0): local, read-only, loopback only.
- Mainnet `ACTIVATION_HEIGHT` is 161948. Regtest and testnet4 start at 0. The replay of mainnet to block 171,486 gives stateHash `2d8255401cc9bace5eeba394b83eb38865ec6713b8d2a8578009b77b76424112` (10,002 P2MR Inscriptions, 10,000 authentic).
- Documents for adopting and maintaining PINS without its first authors: `GOVERNANCE.md`, `docs/STANDARDS-PROCESS.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTING.md`, `docs/GLOSSARY.md`, a map in `docs/README.md`, the five-minute regtest example (`docs/guides/QUICKSTART.md`), the mainnet launch checklist, `CITATION.cff`, and a *Spec proposal* issue template. `packages/protocol/docs-commands.test.ts` keeps every command and flag in a document equal to the code.
- Node.js 22.13 to 24. Dependencies are pinned to exact versions. CI runs on Node 22 and 24, with CodeQL and a dependency audit. Not published to npm (type stripping does not run from `node_modules`).

Known limitations:

- Qbit Wallet v1.0.9 does not sign `0x83`. Qbit Core's wallet does. The trade is run end to end with the wallet of a regtest node (TV6-1). Qbit Wallet cannot be pointed at a regtest node, so it is not part of the recorded runs (`docs/guides/SALE-AND-TRADE.md`).
- A block whose witnesses were discarded by a node started with `-prunewitnesses=1` stops the indexer (PINS-2 §2). The rule is tested with a block fed to the engine (TV2-4), not with a pruning node.
- The bytes of a canonical PNG depend on the zlib build (PINS-4 §5.1). The inflated scanlines do not.
