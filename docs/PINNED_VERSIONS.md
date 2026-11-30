<!-- SPDX-License-Identifier: Apache-2.0 -->

# Pinned Qbit versions

One list of the Qbit and package versions that this repository was written and checked against. Update it when a pin changes. A package is listed as a dependency of this tree only when the code imports it.

| Component | Pin | Role |
|---|---|---|
| Qbit Core | [Qbit-Org/qbit](https://github.com/Qbit-Org/qbit) [**v1.0.1**](https://github.com/Qbit-Org/qbit/releases/tag/v1.0.1) (13 November 2026), tag commit `0439a7e5b37fb3f7e4ddfb735b68961445a882c8`. Linux tarball `qbit-1.0.1-x86_64-linux-gnu.tar.gz`, SHA-256 `5f3ce43c3525328f4f0cdcc898516e274a16e170e4ed91ccf648bbb1094f6cb6` | `qbitd`, `qbit-cli`, regtest and testnet4. The latest release on 30 November 2026 |
| Normative P2MR profile | `doc/consensus/p2mr-v1.md` at tag `v1.0.1` | Consensus behavior. Not BIP-360. |
| `@qbit-oss/pqc` | [**0.1.1**](https://www.npmjs.com/package/@qbit-oss/pqc/v/0.1.1) (29 October 2026) | External SLH-DSA signer. A dependency of this tree. |
| `@qbit-oss/protocol` | [**0.1.2**](https://www.npmjs.com/package/@qbit-oss/protocol/v/0.1.2) (18 November 2026) | Addresses, PSBT, sighash. A dependency of this tree. 0.1.2 adds opt-in PSBT options (`allowDataBranches`, `allowOutputsAboveInputs`) and leaves the address and byte helpers the indexer imports (`p2mrAddressFromRoot`, `hexToBytes`) unchanged. |
| `@qbit-oss/api` | [**0.1.2**](https://www.npmjs.com/package/@qbit-oss/api/v/0.1.2) (18 November 2026) | Esplora and mempool client. Not a dependency of this tree. |
| `@qbit-oss/rpc` | [**0.2.0**](https://www.npmjs.com/package/@qbit-oss/rpc/v/0.2.0) (17 November 2026) | Typed JSON-RPC client for a Qbit node. Not a dependency of this tree: `packages/indexer/rpc.ts` is its own small client. Its cookie rules follow those of `@qbit-oss/rpc` 0.1.0 ([Log in to your node](guides/NODE-LOGIN.md)). |
| Qbit Wallet | [Qbit-Org/qbit-wallet](https://github.com/Qbit-Org/qbit-wallet) [**v1.0.12**](https://github.com/Qbit-Org/qbit-wallet/releases/tag/v1.0.12) (23 November 2026), tag commit `31e682f139ba42c7f4dcf2668f2d964a7f3b7260` | Browser extension cited by PINS-6. What it can and cannot do with a P2MR Inscription is [below](#qbit-wallet-v1012-and-p2mr-inscriptions). |
| qbit-explorer | [Qbit-Org/qbit-explorer](https://github.com/Qbit-Org/qbit-explorer) [**v1.2.1**](https://github.com/Qbit-Org/qbit-explorer/releases/tag/v1.2.1) (16 November 2026), tag commit `4ef8fc48a28ce93e4cfdbd935fb60fd2203d3113` | Qbit's own block explorer. Not the explorer of this repository (`explorer/`). |
| PINS button of qbit-explorer | [Qbit-Org/qbit-explorer#118](https://github.com/Qbit-Org/qbit-explorer/pull/118), merged into the `1.x.x` branch as `b58192ae4` (18 November 2026). Not in a tagged release up to v1.2.1 | A transaction page shows a `PINS` button on an input whose leaf holds a P2MR Inscription envelope, and opens its fields and body. `mempool.qbit.org` served it on 30 November 2026. It reads the envelope only: it does not number, locate or check P2MR Inscriptions, which is the indexer's job. |
| qbit-electrs | [Qbit-Org/qbit-electrs](https://github.com/Qbit-Org/qbit-electrs) **v3.3.0-qbit.1** (25 June 2026), tag commit `5da0ce5f2da657dab6dd74b8108cb2b3e17da1e2` | General Electrum index. Not a P2MR Inscription index. |

Every value above was read from the upstream release page, tag or package registry on 30 November 2026 (Qbit Core, `@qbit-oss/pqc` and qbit-electrs are unchanged since 15 November 2026). The Linux tarball hash is the one in the release's `SHA256SUMS`, and it is also what `sha256sum` gives for the file. The Core tag commit was read from the tag in a clone of Qbit-Org/qbit. The wallet, explorer and electrs commits are the commits the annotated tags point to. The PINS button was checked in the script that `mempool.qbit.org` serves, which holds its code (`togglePinsData`, `isPinsInscription`).

The tests of this repository run on Qbit Core v1.0.1 for every regtest record, and on `@qbit-oss/protocol` 0.1.2 and `@qbit-oss/pqc` 0.1.1 as `package-lock.json` pins them. The Flatbits replay to block 171,486 ([the example](examples/flatbits.md)) was made with `@qbit-oss/protocol` 0.1.1; the code the indexer uses from that package is the same in 0.1.2.

## Figures the specifications rely on

These come from the Qbit Core v1.0.1 source (`src/consensus`, `src/kernel/chainparams.cpp`, `src/chainparamsbase.cpp`, `src/policy`, `doc/consensus/p2mr-v1.md`), not from memory:

| Item | Value |
|---|---|
| Unit | 1 QBT = 100,000,000 bits |
| Supply cap | 210,000,000 QBT, mining only |
| Signature | 3,680 bytes, 32-byte public key, SLH-DSA-SHA2-128s-bounded30 |
| Leaf in force | `0xc0`. Depth-0 control byte `0xc1` |
| Initial stack | 1,000 items, 16,384 bytes each, 131,072 bytes total, per input |
| Weight | `WITNESS_SCALE_FACTOR = 1`. Standard transaction 400,000. Block 2,000,000 |
| Coinbase maturity | `COINBASE_MATURITY = 1000` blocks, so a regtest chain needs 1,001 blocks before the first coinbase can be spent |
| Ports | RPC and P2P: mainnet 8352 and 8355, testnet4 48352 and 48355, regtest **18452 and 18460** |
| Relay / dust | 250 bits/kvB minimum relay, 750 bits/kvB dust |
| Address HRP | mainnet `qb`, testnet4 `tq`, regtest `qbrt`. Bech32m, witness version 2 (`…1z…`) |
| Validation budget per non-empty PQC check | **3,683** in `p2mr-v1.md` and `src/script/p2mr_sizing.h` |

The 3,683 figure is in force on mainnet, regtest and, from height 60,000, testnet4. Testnet4 blocks below height 60,000 keep the original 3,730 (`doc/reference/p2mr-validation-weight-v2.md` and `nP2MRValidationWeightV2Height` in the Core source; future block time v2 activates at the same height). `qbit.org/consensus` section 5.10 says 3,730, which is the testnet4 value before that height. Follow the profile. No specification here uses the 3,730 figure, and a P2MR Inscription reveal does not depend on it.

`rawmr` outputs are expert-only. Qbit Core's wallet will not sign them. A P2MR Inscription signer has to be external.

The npm packages of this tree are pinned to exact published versions (`package.json` has no `^` or `~`), not to git revisions.

## Qbit Wallet v1.0.12 and P2MR Inscriptions

Read from the source at the tag `v1.0.12` and from its [release notes](https://github.com/Qbit-Org/qbit-wallet/releases/tag/v1.0.12). The wallet has no code for PINS: no file of its source reads the `pins` envelope or asks a PINS indexer.

| With a P2MR Inscription, Qbit Wallet v1.0.12… | |
|---|---|
| pays the funding address of a launch | yes. That output holds no P2MR Inscription |
| receives one: its address can be `--creator` or a buyer's receive address | yes. The output arrives as an ordinary output of 10,000 bits and counts in the balance |
| inscribes one (signs a reveal) | **no**. A reveal spends a leaf that carries the envelope after the key's signature check. `@qbit-oss/protocol` 0.1.2 can sign such a leaf only when the caller passes `allowDataBranches: true`, and the wallet never passes it. Inscribe with the reference inscriber |
| lists one for sale: signs its own input with `SIGHASH_SINGLE\|ANYONECANPAY` (`0x83`) for a website (`signPsbt`) | yes, since v1.0.10 ([#211](https://github.com/Qbit-Org/qbit-wallet/pull/211)). Since v1.0.12 ([#242](https://github.com/Qbit-Org/qbit-wallet/pull/242)) the listing can ask a price above the input's value without placeholder inputs. The PSBT comes back signed and not finalized |
| buys one: signs the buyer's inputs with the default hash type | yes |
| knows which of its outputs holds one, or keeps it out of a payment | **no**. It has no coin control |

The risk is the last row. A send picks inputs by value, largest first, and skips only an output that is worth less than the fee its own input adds (3,762 vB at the chosen fee rate: about 941 bits at the minimum relay rate of 0.25 bit/vB). An output of 10,000 bits that holds a P2MR Inscription is therefore an ordinary coin to it: a payment that needs it, "send all" (the 106 largest outputs) and a payment that first combines the account's funds can all spend it. Spent that way, the P2MR Inscription follows the FIFO rule of PINS-3: it can land in the payment, in the change, or in the fee, and a P2MR Inscription in a fee belongs to the miner of the block (PINS-3 §6).

So:

- Do not spend an output that holds a P2MR Inscription as a fee or as part of a payment. Keep P2MR Inscriptions in an account you never pay from, and check where each one is with an indexer (`/inscription/{id}`, `/output/{outpoint}`).
- Do not use "send all" or combine funds in an account that holds a P2MR Inscription.
- To move one, build the transaction with the PINS tools (`npm run inscribe`, and [the sale library](../packages/sale/README.md) for a trade) and broadcast it with `qbit-cli sendrawtransaction`. See [Sell and trade](guides/SALE-AND-TRADE.md#qbit-wallet-and-p2mr-inscriptions).
