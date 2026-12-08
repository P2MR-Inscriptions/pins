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

1. Write the collection config (`collection.json`) and copy it to every place. Its parameters must meet the safety
   floors of [CONFIG.md](CONFIG.md#safety-floors).
2. Make a funding wallet that holds **only** ordinary coins, never an inscribed bit, at a script that nothing else
   inscribes to. It pays the fees of the migration and the sweep; the preflight refuses a funding coin that is
   unconfirmed or at an unknown script.
3. Make the keys and secrets (next section). Install `K_hot` and the server secret on the signer host as systemd
   credentials (`/etc/pins-sale/credentials/`, owned by root, mode 0600); keep only the public half of `K_hot`
   elsewhere.
4. Run your own indexer of this repository, fully synced, next to your own node. The preflights trust its answers
   about inscribed bits and refuse it unless it is on the node's chain, at the node's tip.

### Keys and secrets

Every secret is a file of lowercase hex, with no other text (one trailing newline is allowed), mode 0600, owned by
the user who runs the tool. The tools refuse a file that group or others can read. No tool takes a secret from its
command line or its environment.

| File | What | Format | Where it is made and kept |
| --- | --- | --- | --- |
| `cold.key` | `K_cold`, the cold key | 64-byte secret key: 128 hex characters | Offline computer only |
| `sale.key` | `K_sale`, the key that holds the items before the migration | 64 bytes: 128 hex characters | Offline computer only |
| `funding.key` | The funding wallet key | 64 bytes: 128 hex characters | Offline computer only |
| `sale-hot-key` | `K_hot`, the signer's online key | 64 bytes: 128 hex characters | Made on the signer host |
| `sale-server-secret` | The server secret (refund-now secrets) | 32 bytes: 64 hex characters | Made on the signer host |
| `sale-secret.hex` | The sale secret of the genesis (PINS-5 §8.4) | 32 bytes: 64 hex characters | Offline computer only |

A 64-byte secret key is the key pair as the P2MR signing library stores it: the 32-byte secret part followed by
the 32-byte public key. The public key (`K_hot`, `K_cold`) is the last 64 hex characters. Make one on a computer
with no network, from the operating system's random source, with this repository's own key library:

```sh
umask 077
node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  import { writeFileSync } from "node:fs";
  import { init, keygen } from "@qbit-oss/pqc";
  await init();
  const { secretKey } = keygen(randomBytes(128));
  writeFileSync(process.argv[1], Buffer.from(secretKey).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
  secretKey.fill(0);
' cold.key
chmod 600 cold.key
```

Repeat for `sale.key`, `funding.key` and, on the signer host, `sale-hot-key`. Print a public key with
`tail -c 65 cold.key` (the last 64 hex characters). The server secret is plain randomness:

```sh
umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > sale-server-secret; echo >> sale-server-secret
```

The reference inscriber's `keygen` writes something else: an encrypted keyfile (JSON with a passphrase-stretched
envelope) that holds the issuer, recovery and sale secrets. The sale engine does not read that file. Take the sale
secret out of it with the inscriber on the offline computer and write it as `sale-secret.hex` (64 hex characters,
0600); its SHA-256 must be the genesis's `saleCommitment`, and `setup/order.ts` refuses it otherwise.

Keep a backup of every offline key file on offline media. Losing `K_cold` loses the sweep of the unsold items.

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
   `sale-signer.env` into `/etc/pins-sale/`. Both files are owned by root and not writable by the signer's user.
   In `sale-signer.env` set at least `PINS_SALE_NETWORK`, `PINS_SALE_UNSOLD_ADDRESS`, `PINS_SALE_SCAN_FROM`,
   `PINS_SALE_ORDER_SHA256` and `PINS_SALE_NODE_PORT`. The units already set `PINS_SALE_SOCKET`,
   `PINS_SALE_STORE`, `PINS_SALE_NODE_DATADIR`, `PINS_SALE_NODE_COOKIE` and `PINS_SALE_COLLECTION`.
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
5. Stop the service (`systemctl stop pins-sale-signer`), run `pins-sale stop --height <h>`, start the signer again
   and check that open purchases are refunded now.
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
- **Lost store lock.** If the log says the store lock was lost, another process took the store. That halt is kept
  in memory only (the signer must not write once the lock is not its own), so `resume` does not clear it. Stop the
  service, find and stop the other process, check the journal and the feed, then start the signer again.
- **"could not take the sale store lock".** The signer waits about 5 seconds for a takeover in progress, then
  refuses to start. If no other signer runs (`systemctl status pins-sale-signer`, `pgrep -u pins-sale`), a
  `store.lock.takeover` file was left by a taker that crashed while its pid was reused by an unrelated process.
  With the service stopped, check that no process of the signer's user runs, remove `store.lock.takeover` (never
  `store.lock` while a signer may run), and start the service.
- **Stop for good.** Stop the service first, then `pins-sale stop --height <h>`; the CLI refuses while a signer
  answers on the socket. On its next start the signer loads no hot key and refunds every open purchase now.
- **Back up the store.** Copy the store (`feed.json`, `journal.jsonl`, `items.json`, `cold-signatures.json`) to
  encrypted media at least daily and before every operator command. The journal is the record that keeps an item
  from being delivered twice: never restore an older journal into a running sale. If the store is lost, stop the
  sale (`stop`) and close it from the chain; do not start a new signer on a restored copy without reviewing it.

## 7. Close and sweep

1. When the sale is sold out or you end it, stop the service, run `pins-sale stop --height <h>`, and start the
   signer again until every open purchase is delivered or refunded (`pins-sale status`).
2. Stop the service. Collect the sweep bundle (online, no key):

   ```sh
   sudo pins-sale sweep-check --indexer-url <indexer> --unsold-inscription <id> \
     --funding funding.json --out sweep-bundle.json
   ```

   `<id>` is the P2MR Inscription that records the unsold address (inscriber `unsold-address`); the sweep goes
   only to the address it records. It prints the bundle's SHA-256. Copy the bundle and `feed.json` to the offline
   computer, and carry the digest separately (read it off the screen): it is what proves the bundle was not changed
   on the way. `sweep-check` refuses an indexer that is not on the node's chain at its tip.
3. Offline, start the ledger once and sweep:

   ```sh
   node packages/sale-engine/setup/setup.ts sweep --feed feed.json --bundle sweep-bundle.json \
     --bundle-sha256 <digest> --ledger sweep-ledger.json --ledger-init --cold-key-file cold.key \
     --funding-key-file funding.key --unsold-address <your cold address> --fee-per-kb <fee> --out sweep.json
   ```

   Keep the ledger on the offline computer, and back it up. Run without `--ledger-init` afterwards: the same bundle
   is only ever signed again as the exact recorded plan, and an item already swept is refused. The ledger is the
   replay protection: losing it, or passing `--ledger-init` with a new path on a computer that already swept,
   starts it over, and an old bundle could then be signed again.

   **Sold out.** When every item was sold, the bundle lists nothing to sweep and the step signs and writes nothing,
   but the first run still needs `--ledger-init`. The sale record is still written in step 4.
4. Broadcast `sweep.json`, then write the sale record: `pins-sale record --out sale-record.json`.
