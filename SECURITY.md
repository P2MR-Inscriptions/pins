<!-- SPDX-License-Identifier: Apache-2.0 -->

# Security policy

PINS P2MR Inscriptions are chain data. This repository is the specification and the reference indexer and inscriber.

## Reporting

Report a vulnerability through GitHub private vulnerability reporting: open the [Security tab of the repository](https://github.com/P2MR-Inscriptions/pins/security) and choose *Report a vulnerability*, or go straight to the [report form](https://github.com/P2MR-Inscriptions/pins/security/advisories/new). The report is private: only the maintainers see it. Maintainers acknowledge and respond as soon as they can, and publish an advisory when a fix affects users. Say what you found, how to reproduce it, and which version of the tools or which document it concerns. If you cannot use the form, open a public issue that says only that you have a security report and asks a maintainer to open a private channel. Put no detail in it.

Do not open a public issue for a secret, a key, a seed, or an RPC password. Do not paste those into a report.

## Supported versions

Security fixes go to the latest release and to `main`. Older lines get no backports: a fix is released as a new version of the latest line.

| Version | Supported |
|---|---|
| `main` | Yes |
| `1.6.x` (tag `v1.6.0`): reference tools, transfer engine and sale engine; explorer 1.1.1 | Yes |
| `1.5.x` (tag `v1.5.0`): reference tools, transfer engine and sale engine; explorer 1.1.1 | No: fixes ship in 1.6.x. Upgrade to 1.6.0 |
| `1.4.x` (tag `v1.4.0`): reference tools, transfer engine and sale engine; explorer 1.1.1 | No: fixes ship in 1.6.x. Upgrade to 1.6.0 |
| `1.3.x` (tags `v1.3.0` and `v1.3.1`): reference tools; explorer 1.1.1 | No: fixes ship in 1.6.x. Upgrade to 1.6.0 |
| `1.2.x` (tag `v1.2.0`): reference tools; explorer 1.1.0 | No: affected by [GHSA-7m6v-622m-vm78](https://github.com/P2MR-Inscriptions/pins/security/advisories/GHSA-7m6v-622m-vm78). Upgrade to 1.6.x |
| `1.1.x` (tag `v1.1.0`): reference tools and explorer | No: affected by GHSA-7m6v-622m-vm78. Upgrade to 1.6.x |
| `1.0.x` (tags `v1.0.0` and `v1.0.1`): reference tools and explorer | No: affected by GHSA-7m6v-622m-vm78. Upgrade to 1.6.x |

The specifications PINS-1 to PINS-6 have their own version (1.0.0, 1.1.0, 1.2.0, 1.3.0 or 1.4.0, in the table at the top of each document; the set as a whole is 1.4.0). A report about them is handled like any other report.

## What this tree will not do

- There is no rollback command. `broadcast` does not withdraw a transaction. A second run skips a transaction the node already considers confirmed.
- The indexer undoes a block only when the node disconnects that block. The default undo depth is 1,000 blocks (PINS-2 §4.3). A deeper reorg throws. The process does not invent a chain and it does not broadcast.
- `keygen`, `address`, `root`, `assign`, `sign`, `price`, `unsold-address`, `sale-reveal`, `unsold-transfer` and `close` refuse an RPC URL. Only `utxo`, `broadcast` and `preflight` talk to a node. The issuer keyfile stays on the offline machine. The passphrase is read from the terminal. Tests may set `PINS_KEY_PASSPHRASE`. Do not set that variable for a real key.
- The HTTP API binds to `127.0.0.1` only.
- The reference indexer leaves a sale at `waiting_for_wallet`. It does not keep a sale key online.

## Operator notes

- Keep two encrypted copies of a keyfile, in two places, and do not store the passphrase with either copy.
- The keyfile's scrypt parameters are read from the file, so they are checked before use: a cost below the minimum (`n` = 2^14), or a cost far above what `keygen` writes (`n` = 2^17), is refused with a message. The issuer and recovery keys of a new keyfile come from separate random draws. A keyfile at the minimum cost opens unchanged.
- The funding address from `address` receives one QBT payment. Do not spend it with a wallet that does not understand the commit. Do not reuse it as Reserve, Sale, Change, or Revenue.
- Qbit Wallet can pay that address. It does not sign a reveal leaf: v1.0.12 does not use the `allowDataBranches` option of `@qbit-oss/protocol` 0.1.2. It signs `0x83` from v1.0.10 on (`docs/PINNED_VERSIONS.md`). It has no coin control, so it can spend an output that holds a P2MR Inscription as a fee or in a payment. An ordinary wallet may treat a plain P2MR output as asset-free and may consolidate it.
- A marketplace must not ask a seller for a private key or a seed phrase.
- RPC credentials belong to your local node. They are not a default of this repository.

## Scope

A report about Qbit Core, Qbit Wallet, or `@qbit-oss/*` belongs with those projects. This policy covers the documents and the reference tools in this repository.
