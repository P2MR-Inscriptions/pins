<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sale engine

A reference engine for the committed purchase of a primary sale (PINS-6 §6.2, procedure 2). It is everything a
creator runs to sell the items of a collection that is already inscribed: the offline setup, the online signer, the
operator tools, the monitoring units and the sweep of the unsold items after the sale. It works for any collection;
the collection's name, order digest tag and sale parameters come from one config file.

The protocol pieces (item script, templates, deliveries, refunds, the feed and the buyer checks) are in
[`packages/sale`](../sale/README.md). This package runs them.

## What a sale looks like

1. **Offline**, the creator writes the sale terms into a new feed, migrates every sale item to the item script
   `S_item`, signs one cold signature per item and computes the item order (`setup/`).
2. **Online**, the signer (`signer/main.ts`) watches the chain through its own pruned node. It hands each buyer a
   template, reads their commitment once it is `d` blocks deep, assigns the next items in order and delivers them,
   or refunds the buyer. It holds only the hot key `K_hot` and the server secret, and signs nothing else.
3. The **site** talks to the signer over a Unix socket (`site/signer-client.ts`), publishes the feed, and shows
   each buyer where their purchase stands (`buyer/`). The buyer's wallet checks every template against the pinned
   terms before paying (`../sale/committed-buyer.ts`).
4. **After the sale**, the operator stops the signer, proves that no item can still move (`cli.ts sweep-check`)
   and, offline, sweeps the unsold items to the creator's address (`setup/setup.ts sweep`).

## Layout

| Path | What it is |
| --- | --- |
| `collection.ts` | The collection config: item name, order digest tag, parameters; defaults and validation |
| `signer/` | The signer service (`main.ts`), its engine, journal, feed store, store lock, node checks, socket, signing pool, operator CLI (`cli.ts`), status check and sweep check |
| `signer/env.ts` | Setting names: `PINS_SALE_*` by default, or a namespace of the site's choice |
| `setup/` | Offline tools: `setup.ts` (terms, facts, migrate, cold, sweep), `order.ts` (the item order), `pin-terms.ts` |
| `buyer/` | Browser-safe helpers: purchase state, progress, stored purchases, self refund, feed reader, pinned terms |
| `site/` | Server helpers: the signer client, a per-caller rate limit and its client key |
| `deploy/` | systemd units for the signer, its node and the status timer; the operator wrapper; the node config |
| `docs/` | [Runbook](docs/RUNBOOK.md), [configuration](docs/CONFIG.md), [security model](docs/SECURITY.md), [site integration](docs/INTEGRATION.md) |

## Quick check

```sh
npm ci
node --experimental-strip-types --test 'packages/sale-engine/**/*.test.ts'
```

The tests use fake chains and fake signers, plus real SLH-DSA signatures where a signature matters. Before any real
sale, run the whole [testnet4 rehearsal](docs/RUNBOOK.md#4-rehearse-on-testnet4).

## Rules the engine keeps

- Secrets never come from a command line or an environment variable: keys are systemd credentials or 0600 files,
  and node credentials come from a cookie or conf file.
- Inscribed bits and ordinary funds never mix: every fee is paid by a separate funding wallet whose coins hold no
  inscribed bit, and every preflight fails closed.
- Every decision is journaled before it is signed, and every write first checks that this process still holds
  the store lock.
