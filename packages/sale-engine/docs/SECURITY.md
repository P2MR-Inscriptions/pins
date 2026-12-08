<!-- SPDX-License-Identifier: Apache-2.0 -->

# Security model

What the sale engine protects, from whom, and how. The protocol's own guarantees (a buyer always gets their items or
their money back, and the refund later needs no one's signature) are in PINS-6 §6.2; this page covers the engine.

## Keys and where they live

| Key | Where | Can do | Cannot do |
| --- | --- | --- | --- |
| `K_cold` | Offline only, 0600 file | Cold signature per item; the sweep | Nothing online |
| Sale key (`K_sale`) | Offline only | The migration of the items to `S_item` | Nothing after the migration |
| Funding wallet key | Offline only | Pay the fees of the migration and the sweep | Touch an inscribed bit: its coins hold none |
| `K_hot` | Signer, systemd credential | Sign deliveries of commitments the signer has read on chain | Sign anything else: there is no generic signing method |
| Server secret | Signer, systemd credential | Derive each template's refund secret for refund now | Move an item |

A stolen `K_hot` alone cannot take an item: each item's spend through `L_sale` also needs its cold signature made
offline at setup (PINS-6 §6.2.4 item 7), and the signer refuses to start with an item that has none. A leaked server secret lets someone send refunds now early, which pay
buyers back; the signer halts when it sees a refund it did not decide.

## What the engine guarantees

- **Journal before sign.** Every assignment, delivery and refund decision is written to the journal (fsynced)
  before anything is signed. After a crash the signer decides open commitments again from the journal, never twice.
- **One writer.** The store lock (`store.lock`) is taken before any state is read and held for the signer's life.
  A stale lock (its pid dead) is taken over only under a separate takeover mutex created exclusively; the taker
  re-reads the lock and proceeds only if it is the same file (inode and content) with a dead holder. A live lock
  or a live mutex is never moved or removed. Before every durable feed or journal write the holder checks that the
  lock is still its own (inode and token); if not, it halts in memory, writes nothing, and buyers see "The sale is
  paused." The one narrow case left: a mutex left by a taker that died while holding it counts as stale only once
  its pid is dead, so a recycled pid can delay, but never break, a takeover.
- **Append-only feed.** The feed is hash-chained (`pins-sale-feed/1`) and appended in place; a torn tail from a
  crash is cut back to the last complete entry by the signer only. An append is refused if another writer changed
  the file.
- **Admission control.** A template is issued only if the signer can still deliver it in time at its measured
  signing rate, with a safety margin. Otherwise the buyer is told the sale is busy, before paying.
- **Supply-aware issuance.** Issuance is serialized. A template never promises an item that another open template
  or an undecided commitment already holds; when nothing is free the sale is sold out, and a commitment that cannot
  be filled is refunded now in full.
- **Halt and stop.** Any doubt (a refund it did not decide, a feed changed under it, a reorganization past a
  decision, a lost lock) halts signing until an operator reviews and resumes with a reason. The kill switch
  (`cli.ts stop`) records `sale stopped` in the feed; the signer then starts without `K_hot` and refunds every open
  commitment now.
- **Its own node.** The signer talks only to its own pruned, walletless node on loopback with cookie auth, and
  refuses the site's node settings. A node that lags or is stale makes the signer answer "busy", not sign.
- **The sweep proves itself.** `sweep-check` binds the bundle to the network, the collection root and the journal
  with a SHA-256 the operator carries offline. The offline sweep keeps a ledger, fsynced before the signed output,
  refuses a stale bundle or an item already swept, and re-signs a recorded bundle only as the exact recorded plan.
- **Site limits.** The site reaches the signer only through a socket with a connection limit and read
  backpressure. Per-caller limits key an IPv4 address as itself, an IPv4-mapped or IPv4-translated IPv6 address as
  its IPv4 address, and any other IPv6 address by its /64, with least-recently-seen eviction.

## The host

The units in `deploy/systemd/` run the signer as its own user with no capabilities, a strict read-only system, a
private /tmp, no core dumps and no swap, loopback-only networking and a system call filter. The store is on an
encrypted volume. Keep these settings: a test in `signer/start.test.ts` checks them, and the status unit must keep
every hardening line of the signer unit.

## Reporting

Report a vulnerability as described in the repository's [SECURITY.md](../../../SECURITY.md).
