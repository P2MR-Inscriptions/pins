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

A stolen `K_hot` alone cannot take an item for less than the price: each item's spend through `L_sale` also needs
its cold signature made offline at setup (PINS-6 §6.2.4 item 7), and that signature commits to the output that pays
`price_bits` to the revenue address. A leaked server secret lets someone send refunds now early, which pay buyers
back; the signer halts when it sees a refund it did not decide.

**A compromised signer host.** The store holds every cold signature (they are not secret) and the host holds
`K_hot`. Someone who controls the host can therefore buy any items they choose at the flat price, ahead of buyers
and outside the random order, which defeats the fairness of the sale order (rarity sniping), though the creator is
still paid the price of every item. Protect the host accordingly, watch the status, and stop the sale if in doubt.

## What the engine guarantees

- **Journal before sign.** Every assignment, delivery and refund decision is written to the journal (fsynced)
  before anything is signed. After a crash the signer decides open commitments again from the journal, never twice.
- **One writer.** The store lock (`store.lock`) is taken before any state is read and held for the signer's life.
  A stale lock (its pid dead) is taken over only under a separate takeover mutex created exclusively; the taker
  re-reads the lock and proceeds only if it is the same file (inode and content) with a dead holder. A live lock
  or a live mutex is never moved or removed. Before every durable feed or journal write the holder checks that the
  lock is still its own (inode and token); if not, it halts, writes nothing, and buyers see "The sale is paused."

  What is left: a takeover mutex left behind by a taker that crashed while holding it, together with two takers
  racing to clear it and a stale `store.lock`, can let one of the two end up with a lock that is no longer the one
  at the path. The defense is the check before each durable write, and that check is a check followed by a write,
  not one atomic step: it narrows the window to the time between the two, it does not close it. Run one signer per
  store, under its unit, and this case needs a crash and two concurrent starts. A mutex left by a crashed taker
  whose pid was reused by another process makes the signer refuse to start after about 5 seconds ("could not take
  the sale store lock") until an operator removes it ([RUNBOOK.md](RUNBOOK.md), section 6).
- **Append-only feed.** The feed is hash-chained (`pins-sale-feed/1`) and appended in place; a torn tail from a
  crash is cut back to the last complete entry by the signer only. An append is refused if another writer changed
  the file.
- **Admission control.** A template is issued only if the signer can still deliver it in time at its measured
  signing rate, with a safety margin. Otherwise the buyer is told the sale is busy, before paying.
- **Supply-aware issuance.** Issuance is serialized. A template never promises an item that another open template
  or an undecided commitment already holds; when nothing is free the sale is sold out, and a commitment that cannot
  be filled is refunded now in full.
- **Halt and stop.** Any doubt (a refund it did not decide, a feed changed under it, a reorganization past a
  decision) halts signing, records the halt in the journal, and keeps it until an operator reviews and resumes
  with a reason. A lost store lock is different: the signer must not write once the lock is not its own, so that
  halt is kept in memory only. `resume` does not clear it; the operator stops the service, finds the other process
  that took the store, and restarts the signer. The kill switch
  (`cli.ts stop`) records `sale stopped` in the feed; the signer then starts without `K_hot` and refunds every open
  commitment now.
- **Its own node.** The signer talks only to its own pruned, walletless node on loopback with cookie auth, and
  refuses the site's node settings. A node that lags or is stale makes the signer answer "busy", not sign.
- **The sweep proves itself.** `sweep-check` binds the bundle to the network, the collection root and the journal
  with a SHA-256 the operator carries offline, on another channel than the bundle. The offline sweep keeps a
  ledger, fsynced before the signed output, refuses a stale bundle or an item already swept, and re-signs a
  recorded bundle only as the exact recorded plan. The ledger is the replay protection: if it is lost, or
  `--ledger-init` starts a new one on a computer that already swept (the flag is refused when the ledger file
  exists, but not for another path), an older bundle can be signed again. Back the ledger up and keep it with the
  cold key.
- **Inscribed bits never pay fees.** A separate funding wallet pays every fee, and the migration and sweep
  preflights refuse a funding coin that carries an inscribed bit. Which outputs carry inscribed bits comes from the
  indexer: **the indexer is trusted** for this check. Run your own indexer of this repository, fully synced. The
  `facts` step and `sweep-check` refuse an indexer answer unless the indexer says its tip, is at the node's tip,
  and names a block the node has on its own chain; a lagging indexer or one on another chain is refused. Keep the
  funding wallet's coins at a script that nothing else inscribes to.
- **The terms.** The signer has no terms of its own: it takes them from entry 0 of its feed and checks only that
  they are consistent. It never compares them with the collection config, and editing the config after setup
  changes nothing. What protects buyers from a feed with other terms is the site's pinned terms
  (`buyer/pinned-terms.ts`), shipped with each release: the site opens the sale only if the feed's terms hash,
  `K_hot`, revenue address, `N` and price are the pinned ones.
- **Site limits.** The site reaches the signer only through a socket with a connection limit and read
  backpressure. Per-caller limits key an IPv4 address as itself, an IPv4-mapped or IPv4-translated IPv6 address as
  its IPv4 address, and any other IPv6 address by its /64, with least-recently-seen eviction.

## The host

The units in `deploy/systemd/` run the signer as its own user with no capabilities, a strict read-only system, a
private /tmp, no core dumps and no swap, loopback-only networking and a system call filter. The store is on an
encrypted volume. `/etc/pins-sale/collection.json` and `sale-signer.env` are owned by root and not writable by the
signer's user, and the credentials directory is readable by root only. Keep these settings: a test in `signer/start.test.ts` checks them, and the status unit must keep
every hardening line of the signer unit.

## Reporting

Report a vulnerability as described in the repository's [SECURITY.md](../../../SECURITY.md).
