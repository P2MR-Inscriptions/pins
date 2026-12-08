<!-- SPDX-License-Identifier: Apache-2.0 -->

# Creator runbook

From an inscribed collection to a closed sale with the sale engine. Commands run from a checkout of this repository
(`node --experimental-strip-types` is shortened to `node` below). Read [CONFIG.md](CONFIG.md) and
[SECURITY.md](SECURITY.md) first.

You need three places, kept apart:

- an **offline computer** that holds `K_cold`, the sale key, the funding wallet key and the sale secret;
- a **signer host** (four cores and 8 GB are enough for the defaults) running the signer and its own pruned node;
- the **site**, which serves the sale page and talks to the signer only through its socket
  ([INTEGRATION.md](INTEGRATION.md)).

Every key file is 0600 and holds the key as hex; no tool takes a secret from its command line. Every step of
`setup/setup.ts` has `--dry-run`, which checks everything and writes nothing: run it first, every time.

## 1. Prepare

1. Write the collection config (`collection.json`) and copy it to every place.
2. Make a funding wallet that holds **only** ordinary coins, never an inscribed bit. It pays the fees of the
   migration and the sweep; the preflight refuses a funding coin that is unconfirmed or at an unknown script.
3. Make `K_hot` on the signer host (keep only its public half elsewhere) and the server secret, and install both as
   systemd credentials (`/etc/pins-sale/credentials/`, root-only).

## 2. Set up the sale (offline)

```sh
# The terms, as entry 0 of a new feed:
node packages/sale-engine/setup/setup.ts terms --collection collection.json --network testnet4 \
  --cold-key-file cold.key --hot-public <K_hot hex> --revenue-address <your P2MR address> \
  --price-bits <price> --v-u <bits per item> --collection-root <root hex> --out feed.json
# The terms the site will accept, shipped with the site:
node packages/sale-engine/setup/pin-terms.ts --feed feed.json --network testnet4 --out pinned-terms.json
```

Online, with no key, read the facts of the item and funding outputs from your node (cookie file) and an indexer:

```sh
node packages/sale-engine/setup/setup.ts facts --network testnet4 --cookie-file <node cookie> \
  --rpc-url http://127.0.0.1:<port>/ --indexer-url <indexer> --items items-in.json --funding funding.json --out facts.json
```

Back offline: migrate the items to `S_item`, then make one cold signature per migrated item.

```sh
node packages/sale-engine/setup/setup.ts migrate --feed feed.json --sale-key-file sale.key \
  --funding-key-file funding.key --items items-in.json --funding funding.json --facts facts.json \
  --change-address <funding address> --fee-per-kb <fee> --out migration.json
node packages/sale-engine/setup/setup.ts cold --feed feed.json --cold-key-file cold.key \
  --items migrated-items.json --out cold-signatures.json
```

Broadcast the migration, wait for it to confirm, then make the item order (PINS-5 §8.4). It is the only tool that
reads the sale secret before the sale reveal:

```sh
node packages/sale-engine/setup/order.ts --collection collection.json --secret-file sale-secret.hex \
  --sale-commitment <from the genesis> --block-hash <blockhash(H_seed) as the node prints it> \
  --items migrated-items.json --out items.json
```

It prints `PINS_SALE_ORDER_SHA256=<digest>`: put that line in the signer's settings.

## 3. Install the signer

1. Create the users and groups of [CONFIG.md](CONFIG.md#deployment-names), the encrypted store volume
   (`/srv/sale-store`, owned by `pins-sale`, 0700) and the node data directory.
2. Copy `feed.json`, `items.json` and `cold-signatures.json` into the store, and `collection.json` and
   `sale-signer.env` into `/etc/pins-sale/`. Set at least `PINS_NETWORK`, `PINS_SALE_UNSOLD_ADDRESS`,
   `PINS_SALE_SCAN_FROM`, `PINS_SALE_ORDER_SHA256` and `PINS_SALE_NODE_PORT`.
3. Install `deploy/qbit/sale-node.conf` (set the network section and ports), the units of `deploy/systemd/` and
   `deploy/bin/pins-sale`. Start `pins-sale-node`, let it sync, then start `pins-sale-signer`.

The signer refuses to start, and says why, on any doubt: a feed of another network, a hot key that is not
`K_hot`, an order digest that does not match, an item without a valid cold signature or not unspent at `S_item`,
another signer on the socket, a held store lock, a node that is not its own or keeps too few blocks.

## 4. Rehearse on testnet4

Do the whole sale on testnet4 with a few test items before mainnet, with the same config except the network:

1. Set up, install and open as above.
2. Buy one item and several items; check the delivery and the status page of each.
3. Buy more than is left; check that the extra is refunded now in full.
4. Let one purchase wait past `h_c + N` with the signer stopped; send its refund later yourself from the page.
5. Run `pins-sale stop --height <h>`, start the signer again and check that open purchases are refunded now.
6. Close and sweep (section 7) and check the sale record.

Only when every step behaves as described, set up mainnet from the start with new terms.

## 5. Open the sale

Publish the site with `pinned-terms.json` for the network. The site opens the sale only if the feed's terms match
the pinned terms. Watch the first purchases end to end.

## 6. Monitor

- `sudo pins-sale status` (or `--json`) is read-only and safe while the signer runs. It exits 0 (OK),
  1 (WARNING) or 2 (CRITICAL). `pins-sale-status.timer` runs it every 5 minutes; point the status unit's
  `OnFailure=` at your own alert.
- The units restart on failure and stop after five restarts, so a crash loop stays visible.
- **Halt.** On any doubt the signer stops signing and the site says "The sale is paused." Read the journal and the
  log, fix the cause, stop the service, then `pins-sale resume --reason "<what you checked>"` (after a
  reorganization, with `--rescan-from <h>`) and start it again.
- **Stop for good.** `pins-sale stop --height <h>` with the service stopped. On its next start the signer loads no
  hot key and refunds every open purchase now.

## 7. Close and sweep

1. When the sale is sold out or you end it, run `pins-sale stop --height <h>` and start the signer until every open
   purchase is delivered or refunded (`pins-sale status`).
2. Stop the service. Collect the sweep bundle (online, no key):

   ```sh
   sudo pins-sale sweep-check --indexer-url <indexer> --unsold-inscription <id> \
     --funding funding.json --out sweep-bundle.json
   ```

   `<id>` is the P2MR Inscription that records the unsold address (inscriber `unsold-address`); the sweep goes
   only to the address it records. It prints the bundle's SHA-256. Copy the bundle, the digest and `feed.json` to the offline computer.
3. Offline, start the ledger once and sweep:

   ```sh
   node packages/sale-engine/setup/setup.ts sweep --feed feed.json --bundle sweep-bundle.json \
     --bundle-sha256 <digest> --ledger sweep-ledger.json --ledger-init --cold-key-file cold.key \
     --funding-key-file funding.key --unsold-address <your cold address> --fee-per-kb <fee> --out sweep.json
   ```

   Keep the ledger on the offline computer. Run without `--ledger-init` afterwards: the same bundle is only ever
   signed again as the exact recorded plan, and an item already swept is refused.
4. Broadcast `sweep.json`, then write the sale record: `pins-sale record --out sale-record.json`.
