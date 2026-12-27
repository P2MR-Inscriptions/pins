# Transfers of P2MR Inscriptions (`packages/transfer`)

`packages/transfer` moves P2MR Inscriptions that sit at offset 0 of their own outputs to P2MR recipients, one output per
item, with the fee paid by one separate funding coin that holds no P2MR Inscription. It holds no key: every signature
comes from the holder's and the funder's own wallets, in two passes by default, or in one pass when single-account
funding is explicitly enabled in library policy (`allowSameAccountFunding: true`, library-only; the CLI is two-account
only).

The core (everything outside `node/`) imports no Node module and runs in a browser. `node/` holds the ledger store, the
directory lock, the node reads and the CLI.

## Transaction shapes

| Kind | Inputs | Outputs |
|---|---|---|
| `gift` | items `0..n-1` (holder), funding coin `n` | output `i` = value of input `i` to recipient `i`; output `n` = change to the funding address |
| `move` | as `gift`, only allow-listed records | every output to the configured cold address |
| `release` | one reserved funding coin | one output to the funding address |
| `cpfp` | the unconfirmed change of a stuck send | one output to the funding address |

Version 2, locktime 0, nSequence `0xfffffffd`, `SIGHASH_DEFAULT` (no sighash type field). Each input carries its witness
UTXO and the leaf derived from its 32-byte key. First in, first out (PINS-3 section 3): item `i` lands at offset 0 of
output `i`, and no funding bit reaches an item output.

Weight (= size on Qbit) of a transfer of `n` items: `12 + (n + 1) × 3,805` (1 item: 7,622; 10 items: 41,867). A
self-spend weighs 3,817. The fee is `ceil(weight × rate / 1000)` with the rate in milli-bits per weight unit.

## Fee caps

Both caps are caller options with defaults:

| Option | Default | Opt-out |
|---|---|---|
| `maxFee` | 250,000 bits per transaction | `"disabled"` |
| `maxFeeRateMilli` | 5,000 (5 bits per weight unit) | `"disabled"` |

Leaving a cap out means its default, never "no cap": only the explicit value `"disabled"` turns a cap off
(`resolveCaps`, `capFromText` for text such as an environment value). The `maxfeerate` given to `sendrawtransaction`
follows the configured rate cap. On mainnet neither cap can be `"disabled"` (the policy is refused) and the node's
`maxfeerate` is never 0; on testnet4 and regtest a disabled rate cap sends `maxfeerate` 0 and every command says so.
`broadcast` also compares the fee and rate the node computes in `testmempoolaccept` with the caps. The most items one transfer may move is derived from the caps and the funding coin
(`itemCap`): 63 at 1 bit/WU and 11 at 5 bits/WU with a 250,000-bit coin, never more than 104. A request over the cap is
refused, never split.

## Single-account mode (one-pass signing, library-only)

By default, `preflight` requires `holderKey` and `fundingKey` to derive distinct addresses (two-account, two-pass
signing). Setting `policy.allowSameAccountFunding = true` (strict boolean `true`) in library policy opts into
single-account transfers where `holderKey` and `fundingKey` derive the same address so one wallet `signPsbt` pass signs
all `n + 1` inputs. Single-account mode is **library-only** (for browser and application callers); the transfer CLI
remains two-account only and `loadPolicy` rejects `allowSameAccountFunding` in policy files. Only `preflight` (called
by `planTransfer`) enforces the policy opt-in, so callers must always plan through `planTransfer` (or `preflight`).

Every UTXO-level bit-segregation invariant remains strictly enforced in single-account mode:
- Inputs `0..n-1` are isolated P2MR Inscription UTXOs at offset 0 (verified by the live indexer).
- Input `n` is a distinct ordinary-QBT UTXO (`request.funding` strictly disjoint from every item outpoint, verified
  to hold no P2MR Inscription by the live indexer, and refused with `P14` if it appears in `policy.allow`,
  `policy.expectedHeld`, `policy.canaries`, `facts.holderHeld`, or `facts.canaryAt`).
- Outputs `0..n-1` carry exact `input[i].value` to recipient `i` (P17/P18), and output `n` returns exact
  `fundingValue - fee >= 2,855` bits change to the funding address (never below `DUST_BITS`).
- Self-transfers (sending to the holder's own address) remain rejected by P11.
- `verifySingleAccountPsbt` and `finishSingleAccountTransfer` verify the same-account rule, `unsignedTxid` mutation,
  witness UTXOs, leaf scripts (unfinalized and wallet-finalized), fee, fee cap, dust floor, outpoint disjointness, FIFO
  routing (when `indexed` is supplied), and all `n + 1` PQC signatures under the single key. They fail closed if
  `holderKey` and `fundingKey` differ.
- `checkHolderPass` with `{ singleAccount: true }` checks only the same-account rule, `unsignedTxid`, and all `n + 1`
  signatures (it does not re-check witness UTXOs, leaf scripts, fee caps, dust floor, or FIFO).

## Preflight

`preflight` runs P1 to P16 on facts gathered by injected readers (`gatherFacts`); `verifyTransferPsbt` runs P17 (shape,
leaves, fee and change recomputed from the PSBT) and P18 (first-in-first-out map); `checkHolderPass` and
`finishTransfer` run P19 and P20 (every signature checked against the digest computed here; finalizing does not
verify). Every check fails closed. The operator's computer runs all of them except the ledger rows P8 and P15. The
fresh re-run before broadcast (P22) repeats P1 to P8 and P13 to P15 on new facts.

P15 refuses a funding coin that a live send of the ledger already reserves. Its message names that send and says:
"If the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain"
(a send can be voided only before its first signing).

A move carries exactly one collection record, to the cold address, which must be a P2MR address that is neither the
holder nor the funding address.

## Records are never gifts (P5)

A P2MR Inscription is treated as a collection record when a field value contains a schema text the indexer reports in
`/status.schemas`, or when it was revealed in one of the policy's `recordTxids` (the genesis reveal). The second rule is
needed because the reference inscriber writes the leaf list with no field 5: like the indexer, the transfer finds it by
the genesis reveal it shares, so `recordTxids` is required in every policy. In a move the rule is inverted: the item
must be exactly the listed record.

## Ledger

`pins-transfer-ledger/2`: JSON lines, one ledger per holder address, one writer (a directory lock). Each line is
`{v, seq, prev, at, send, kind, ...}` where `prev` is the SHA-256 of the exact bytes of the previous line. The first
line, `opened`, records the ledger's network; every command refuses a ledger of another network than its policy, and
the mainnet gates follow the ledger's own network. Events: `opened`, `planned`, `verified-a`, `signing`,
`holder-signed`, `signed`, `verified-b`, `broadcast`, `seen`, `confirmed`, `final`, `reorged`, `conflicted`,
`parent-missing`, `released`, `voided`.

The hash chain is unkeyed: it shows a changed or missing line, not a whole ledger rewritten consistently. The anchor
is the head the operator types into `verify-psbt` (`--ledger-head`), which every verdict signs. A torn last line is cut
off at open and reported with a warning.

The signed raw transaction is stored at `signed`, before verdict B. Anyone who can read the ledger could broadcast it
outside the CLI; keep the ledger readable by the service account only.

The ledger rules: on mainnet, signing needs `verified-a` for the exact
PSBT and broadcasting needs `verified-b` for the exact transaction; a send can be voided only before its first signing;
after that its items and funding coin stay reserved until it is final or released by proof (a conflicting spend with 6
confirmations). A request id is bound to the digest of its content.

## CLI

```
node --experimental-strip-types packages/transfer/node/cli-transfer.ts <command> ...
```

| Command | Where | What |
|---|---|---|
| `plan` | server | preflight on the server's node and indexer, build the PSBT, record `planned` |
| `verify-psbt init` | operator's computer, once | create the attestation key and pin the policy digest |
| `verify-psbt --stage a\|b` | operator's computer | independent facts, P1–P20 without the ledger rows; print the digests, every input and output, the fee and rate, the caps and any override; sign a verdict |
| `attest` | server | record `verified-a` or `verified-b` when the verdict's signature verifies |
| `signing`, `holder-signed`, `signed` | server | record the wallet passes, with P19 and P20 |
| `broadcast` | server | the gate, P22 fresh re-run, P21 `testmempoolaccept` with the fee checked against the caps, then `sendrawtransaction`; the ledger records `broadcast` only after the node took it |
| `reconcile`, `release`, `void`, `status` | server | chain facts into the ledger, release by proof, void before signing, show the network and the head |

### Exit codes

`help`, `--help` and `-h` print the command list and these codes to standard output and exit 0. A call with no arguments
is an input error: it prints the same text to standard error and exits 2.

- `0`: done. An identical `plan` of a send that still holds its plan is "already planned" and also exits 0.
- `1`: a refusal by a check or by the chain:
  - `plan`: a preflight problem; a request whose send is voided, released or final (the states that no longer hold a plan:
    the message names the send and its state and says to plan a new request); a PSBT that cannot be rebuilt as recorded
    (a re-plan, for example of a send whose coin or item was spent);
  - `verify-psbt`: the facts cannot be read, the expected transaction cannot be built, or a check fails;
  - `holder-signed` and `signed`: the signed PSBT fails its check (P19, P20);
  - `broadcast`: the fresh re-run refuses (P22), the node would not accept the transaction or computes another fee (P21),
    or the node did not take it;
  - `reconcile`: at least one send could not be settled (an RPC error is reported, and the other sends go on).
- `2`: an input conflict or a usage error, printed as `error: ...`: no command, a missing or unknown flag or command, a request id
  already planned with other content, or a `--accelerates` or `--releases` that does not match the send recorded for
  the request.

A `plan` refused with exit 1 or 2 writes no file and no ledger line.

### Attestation: the verdict

The server never prints or computes a code. `verify-psbt init --config DIR --policy p.json` runs once on the operator's
computer: it creates an ed25519 key there (it controls no funds and never leaves that computer) and pins the digest of
the operator's policy file. Put the printed public key in the server's policy as `attestationKey` (the policy digest
leaves that field out, so both copies of the policy keep one digest).

Every passing `verify-psbt` prints a verdict, `<stage><head seq>.<signature>`: an ed25519 signature over the stage, the
network, the PSBT's sha256 (stage a) or the signed transaction's sha256 (stage b), the policy digest, the request digest
and the ledger head it was given (`--ledger-head SEQ:HASH`, as the server shows it). `attest` rebuilds that message
from the server's own ledger and policy and records the verified event only when the signature verifies, so a verdict
for another PSBT, transaction, request, policy or ledger is refused. `verify-psbt` refuses a policy file whose digest is
not the pinned one.

Stage b accepts the signed PSBT (finalized or not) or the raw transaction (`--rawtx FILE`, hex). It rebuilds the
expected transaction from the request and the chain's values, requires the same txid, and checks every witness is
exactly [signature, expected leaf script, expected control block] with a valid signature by the expected key.

Overrides never come from a request or bundle alone: a request that allows duplicate recipients needs the operator's
own `--accept-duplicates`, and a move needs `--allow-move`, both on `plan` and on `verify-psbt`. The printout shows them
first, as `!!! OVERRIDE: … !!!`.

### Reconcile and `-txindex`

`reconcile` handles each send on its own (an RPC error is reported and the others go on; the exit code is then 1). A
confirmed send is checked again at its recorded height: if the block hash there changed, it records `reorged`; it
records `final` only with the same block hash and 6 confirmations. It finds a send in the mempool
(a verbose `getrawtransaction` without a block hash) or in a block through one of its own unspent outputs (`gettxout`,
then `getrawtransaction` with the block hash, whose confirmations give the height, checked with `getblockhash`), so no
`-txindex` is needed. The engine calls only the node methods in `ENGINE_NODE_METHODS` (`node/reads-node.ts`), so a
login whose `rpcwhitelist` has those is enough. When an input is gone and the send is nowhere, it records `conflicted`, or
`parent-missing` for a CPFP whose parent left the mempool and is not a confirmed send of the ledger. An input that is
spent in the mempool but still unspent in the chain (`gettxout` with and without the mempool) means the send cannot be
in a block: it is `conflicted` (the spender named from `gettxspendingprevout`), with or without `-txindex`; this is how
a send replaced by its release is recorded on a node without `-txindex`. A send whose
outputs are all spent is looked up in the blocks of its linked confirmed sends (its parent and its children), then at
every height from its parent's block to its child's (from the parent's block to the tip, or up to the child's block,
when only one is known; at most 1000 heights per send), which needs no `-txindex`. A block's "not in this block" answer
is remembered for the rest of the run, and so is each height's block hash, which is forgotten at the start of every pass and
when the tip is read again after a height mismatch. The walk costs at most one `getblockhash` per height per pass and one
`getrawtransaction` per height and send per run. These cached hashes only find a block: before `reconcile` records
`confirmed` or `final`, it reads the tip and the block hash at that height from the node again (the tip first), so a
block replaced during the run is never recorded, a `confirmed` send whose block was replaced is recorded `reorged`, and
`final` (never re-checked) is only written on a block that was on the best chain at that moment. A best chain shorter
than that height counts as replaced only when `getblockhash` gives the node's own answer for it (RPC error -8, "Block
height out of range"); any other error is reported and `reconcile` exits 1. A send can only be found through a linked
send already recorded confirmed, so `reconcile` repeats its pass while the previous pass recorded a new confirmation (at
most once per send), and writes `parent-missing` only after the last pass: one run settles a release and a chain of
CPFPs mined together. When the height a block answer implies holds another block, the tip and the answer are read once
more (a block may have arrived); only a second mismatch is reported (with `-txindex`) or read as "not in this block". A
linked block that is no longer on the best chain is never used, and a parent counts as confirmed only while its recorded
block is still on the best chain. Only the node's "not found in the provided block" and "block not available" answers
are read as "not in this block"; any other error is reported. Only a confirmed send whose outputs are all spent needs
`-txindex` to be found; without it, that send stays as it is and `reconcile` says so. If another transaction spent one
of its inputs, record that with `release --send SEND --spent-by TXID --block HASH` once that spend is 6 blocks deep.
`release --spent-by TXID --block HASH` reads the conflicting transaction in that block, so it needs no `-txindex`
either.

A CPFP plan spends the change of a send still in the mempool, which no indexer has seen yet. The server checks that
one output against its ledger and its node (`pending-change.ts`), and P14 (with a warning) and P18 then accept it only
when all of these hold:

- the ledger has exactly one send in `broadcast` or `seen` whose change is this outpoint, with its txid, its raw
  transaction and that transaction's sha256 recorded and in agreement, and (for a send with items) its holder pass; on
  mainnet, the operator's verified-b verdict for that raw transaction must be recorded too (a send that someone else
  broadcast can reach `seen` with only verified-a, and is not accepted as a parent);
- the recorded raw transaction is the planned one, read from its bytes: its inputs are the recorded items in order and
  then the recorded funding coin, output `i` pays the recipient of item `i`, and the outpoint is the last output, right
  after one output per item (output 0 of a release or a cpfp), and pays the funding address; the coin's value is read
  from these bytes, and P14 refuses a node that reports another value;
- one `getrawtransaction` call (verbose, no block hash) shows the send in the node's mempool, not in a block, with
  bytes that hash to the same txid. The txid commits to every input and output, so only the witness may differ, and a
  copy with another witness is accepted.

Why this is enough, by induction on the chain of unconfirmed parents. A gift, move or release parent spent a confirmed
funding coin that P14 checked on indexed data, and P18 put every item bit at offset 0 of its own item output, so its
change holds only funding bits. A cpfp parent spent a pending change that passed this same check, and has one output,
so its change holds only the bits of that clean input. A CPFP of a CPFP is therefore supported: each link is checked
on its own, and since a transaction cannot stay in the mempool without its unconfirmed ancestors, the node check
covers the chain. Any other funding coin the indexer does not know is refused, including an item output of the same
send; the refusal names the failed condition in the P14 message.

The check is not atomic with the broadcast: the parent can leave the mempool, be replaced or confirm after it. So
`broadcast` runs the same check again (P14 is in its re-check list), and a parent that is gone, replaced or confirmed
refuses the child before anything is sent. If the parent disappears after that, the node rejects the child (missing
inputs) and nothing is lost; `reconcile` then records `parent-missing`. A node error (unreachable, login refused) is
reported as such and also refuses.

The operator side does not use this exception. `verify-psbt` checks a CPFP of a pending change only with
`--facts traced` and `--ledger-copy`: the trace finds the parent in the ledger copy, re-checks its shape, its funding
input and that the change overlaps only that input, and needs the explorer to serve the parent from its mempool. In
`--facts indexer` mode the indexer does not know the coin, and `verify-psbt` refuses.

`--funding-allow FILE` (testnet4 and regtest only; refused on mainnet) replaces the policy's funding coins. Its sha256
is printed and bound into the verdict; pass it to `attest` with `--funding-allow-sha256`. Item labels in the printout
come from the operator's pinned policy (or the P2MR Inscription id), never from the request or bundle.

`verify-psbt` takes the request and the PSBT either as two files (`--request r.json --psbt FILE`) or as one bundle
saved from an admin panel (`--bundle b.json`, kind `pins-transfer-bundle/1`). The policy always comes from the
operator's own `--policy` file, never from the bundle; the bundle's network, holder key and funding key must match it
exactly, or `verify-psbt` refuses.

Running `plan` again for a request id (a re-plan) follows one rule for every send kind (gift, move, cpfp and release):

1. The request must have the same content as when it was planned; otherwise `plan` refuses it (`request ID was planned with other content`, exit 2).
2. If its send is voided, released or final (the states that no longer hold a plan), `plan` prints the send id and its state, says to plan a new request, exits 1 and writes no file and no ledger line. It never rebuilds or prints such a plan.
3. A link flag given on the re-plan must be the one recorded for the send. `--accelerates` or `--releases` with another send, or with a send when the request was planned without it, is refused (`--accelerates X does not match send Y, planned without it (if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain)`, exit 2), and nothing is written or rebuilt. A link cannot be added to a planned send: if the send is still planned, void it and plan a new request with the flag; once it is signed, release it or wait for the chain.
4. Otherwise the PSBT is rebuilt from fresh facts, with the ledger view the first plan had: the send itself and, for a release that replaces a send, that one replaced send are left out of the view, and every other send is kept (another live send on the same coin or item still refuses with P15). If the rebuilt PSBT has the recorded hash, `plan` writes the file again (for a lost file), prints "already planned" and exits 0, with the same flag or with none. If the chain changed so that it cannot be rebuilt as recorded, `plan` exits 1: if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain.

`--releases SEND` is
only for a release request and must name a send that is signed or later and not settled, with the same funding coin.
When that send is already in the mempool, its funding coin is spent there, and P13 would refuse it as spent. The
release may then replace it (with a higher fee), under these conditions only (`checkReplacedSpend` in
`pending-change.ts`, checked at `plan` and again at `broadcast`): the release names the send with `--releases`, the
send is `broadcast` or `seen` and its funding coin is this one, its recorded raw transaction and sha256 agree and spend
this coin as their last input, and the node's `gettxspendingprevout` names that transaction as the coin's spender (or,
at a repeated broadcast, this release). P13 then shows a warning instead of "spent". Any other mempool spender, a
confirmed spend, or a node error still refuses. The coin itself is a confirmed coin, so P13's confirmation, script and
value checks and P14's indexed check still apply, and a release has no item inputs: no P2MR Inscription bit can reach
its fee. The replaced send leaves the mempool and `reconcile` records it `conflicted`; once the release has 6 confirmations,
`release --send <replaced> --spent-by <release txid> --block <hash>` records it `released`, and its items can be planned
again. A child already signed on the replaced send's change is refused at `broadcast` (P14: its parent is not in the
mempool); once the replaced send is `released`, `reconcile` closes that child as `released` too (proof
`parentReleased`: the coin it spends can never exist). A stuck stand-alone release (one that released nothing in the
mempool) can be replaced the same way by a release that names it with `--releases`. A release that itself replaced a
send cannot be replaced: the send it replaced is still a live `conflicted` send that reserves the same funding coin, so
`plan` refuses a second release of that coin. Accelerate such a release with a CPFP of its change instead
(`--accelerates <release>`); its change is the one output of the release, which the CPFP check above accepts. On the
operator's computer, `verify-psbt` makes the same check
from its `--ledger-copy` (the send that the copy's planned release for this request names with `--releases`) and the
spender that the facts' own explorer answer named for the coin (unconfirmed only, no second read); without a
ledger copy, or without a planned release for the request in it, the coin stays "spent". The ledger copy is read once
and must end at `--ledger-head` in both facts modes. On regtest there is no official explorer: give `--explorer`.

`--accelerates SEND` is optional and only for a cpfp request; when given, it must name the one send waiting in the
mempool whose change the request spends, and the ledger records it as the link. Without it the parent is still found
by its change, under the same checks.

A plan made without it reserves that change coin and records no link; planning the same coin again with the flag under
another request id is refused by P15 until the first send is voided, and planning the same request id again with the
flag is refused (see the re-plan rule above), so the flag is never ignored.

RPC credentials are never taken as arguments: any RPC flag naming a user, password, auth, login, token or cookie value
(`--rpc-user`, `--rpcpassword`, `--rpc-auth`, ...), an RPC URL with a user or password in it, and single-dash forms
such as `-rpcpassword` followed by `=` and a value are refused without echoing the value. Use `QBIT_RPC_USER` and
`QBIT_RPC_PASSWORD`, `--rpc-cookie-file`, `--rpc-datadir` or `--rpc-conf` (a node configuration file).

## Independent facts for `verify-psbt`

`verify-psbt` gets its facts through one interface, `IndependentFacts`:

- **Mainnet: provenance tracing through the official explorer only** (`https://mempool.qbit.org`, its electrs API). The
  official explorer serves chain facts but no P2MR Inscription locations, so `verify-psbt` derives them itself: from the
  reveal transaction (named by the item's id, listed in the operator's allow-list snapshot) it decodes the envelope from
  the reveal witness, then follows the item through every spend by first-in-first-out offsets to its current outpoint,
  where it must sit at offset 0. At every hop the output holding the item may overlap only the input that carries it, so
  no other P2MR Inscription can share that output; otherwise it fails closed. The funding coin must trace back through
  funding-only ancestry (the change of sends recorded in the operator's ledger copy, checked against the head the
  operator recorded) to a coin on the operator's funding allow-list. Any unavailable fact refuses. `--pins-indexer` and
  any other explorer are refused on mainnet.
- Every transaction is read as raw bytes (`/tx/:txid/hex`) that must hash to its txid; values and scripts come only
  from those bytes. The txid does not commit to witnesses, so the witness bytes (and the envelopes decoded from them)
  rest on the explorer's word; the server's own node and indexer check the same items independently. Each "spent by" answer is checked against the spending transaction's own input. Envelopes
  are decoded in every transaction of the trace and of the funding ancestry, with the indexer's own rules (annex
  stripped, leaf version 0xc0, the indexer's pointer reading, copied byte for byte and checked by a parity test); any
  envelope there fails closed. The funding allow-list coin is the accepted root: the transaction that created it must
  reveal no envelope.
- **Testnet4 and regtest:** the same tracing (`--facts traced`, with `--explorer` on regtest), or a PINS indexer the
  operator names (`--facts indexer --pins-indexer URL`).

### What each source observes

| Fact | Server (node + indexer) | `verify-psbt`, traced | `verify-psbt`, indexer |
|---|---|---|---|
| Chain (P1) | node | not observed: taken from the explorer URL (on mainnet only the official one is accepted) | same |
| Syncing (P1) | node | a tip older than 6 hours counts as syncing (fail closed) | same |
| Indexer standards (P1), one tip (P2) | indexer | not observed: reported as "not checked by this source", checked on the server | indexer |
| Items: place, offset 0, sole occupant (P6, P7) | node + indexer | traced (fail closed) | explorer + indexer |
| Whole holder list (P3) | indexer | not observed: this send's items and the canaries are traced; the rest is checked on the server | indexer |
| Funding coin holds no P2MR Inscription (P14) | indexer, or the checked pending change for a CPFP | traced through its ancestry (fail closed) | indexer |
| Other coins at the funding address (P14, a warning) | indexer | not observed, checked on the server | indexer |

The known-answer check (P3) rests on the allow-list snapshot, built once at freeze from the collection's genesis and
leaf list and verified by the replay.
