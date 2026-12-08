<!-- SPDX-License-Identifier: Apache-2.0 -->

# Configuration

The sale engine has two kinds of configuration: the **collection config**, the same for every tool and fixed for
the whole sale, and the **settings** of each host, given as environment variables. Keys and secrets are neither:
they are systemd credentials (online) or 0600 files (offline).

## Collection config

A JSON file, validated as a whole before a tool does anything (`collection.ts`):

```json
{
  "itemName": "Example Items",
  "orderDigestTag": "example-items/sale-order/1",
  "parameters": { "PAD": 3000, "d": 2, "N": 1440, "M": 12, "B": 30, "E": 30, "q_max": 21, "cap": 21 }
}
```

| Key | Meaning | Rule |
| --- | --- | --- |
| `itemName` | What buyer-facing refusals call the items | 1 to 64 printable characters: no line breaks, control or bidirectional characters |
| `orderDigestTag` | Domain tag of the item order digest. Choose your own and never change it once the order is made | 2 to 4 parts of lowercase letters, digits, `.`, `_`, `-`, joined by `/`; at most 128 characters |
| `parameters` | The procedure-2 parameters of PINS-6 §6.2.2. Optional; a missing value takes its default | see below |
| `uncappedReason` | Required only when `cap` is `null`: why this sale has no per-buyer limit | Printable text, at most 500 characters |

Any other key is refused, including names such as `toString` or `__proto__`.

| Parameter | Default | Floor | Meaning |
| --- | --- | --- | --- |
| `PAD` | 3000 | 2,855 | Value, in bits, of the padding output of a delivery, returned to the buyer |
| `d` | 2 | 2 | Confirmations of a commitment before its items are assigned |
| `N` | 1440 | 144 | Refund delay in blocks (about a day; PINS-6 suggests 144): from `h_c + N` anyone may send the refund later |
| `M` | 12 | 6 | Delivery margin in blocks: no delivery is signed for block `h_c + N − M` or later |
| `B` | 30 | 3 | Blocks between two delivery fee tiers (`D_1`, then `D_2`, then `D_4`). PINS-6 suggests 3; 30 suits a queue limited by signing, where a higher fee tier speeds no one up |
| `E` | 30 | 6, and below `N` | Lifetime of a template, in blocks |
| `q_max` | 21 | 1 to 10,000, at most `cap` | Most items one commitment may ask for |
| `cap` | 21 | a number, or `null` with `uncappedReason` | Most items one buyer may get over the sale |

The defaults suit one signer host of four cores: with `N` 1440 and `B` 30 the admission window is
`N − M − d − 1 − 2B` = 1365 blocks. The setup also refuses any combination that PINS-6 §6.2.2 does not allow.

### Safety floors

The format allows smaller values, but every tool refuses a collection config or a `--params` file below these
floors, because the risk falls on the creator or makes buyers wait:

- **`d` at least 2.** `d` is the creator's protection against a double-spent payment: items are assigned only
  after `d` confirmations, and the signer halts on a reorganization deeper than `d`. With 1, a one-block
  reorganization can undo a payment after its items were delivered.
- **`N` at least 144** (about a day). Below it, too few blocks are left to deliver before the refund later.
- **`M` at least 6.** The margin keeps a delivery from racing the buyer's own refund later in the same blocks.
- **`B` at least 3** (PINS-6's value). Smaller spacing escalates fees before a delivery had a fair chance to confirm.
- **`E` at least 6, and below `N`.** A template must live long enough for a buyer's payment to confirm, and expire
  well before refunds open.
- **`PAD` at least 2,855 bits**, so the padding output is never dust.
- **`q_max` at most `cap`**, and **`cap` is a number** unless `uncappedReason` says why not. Without a cap one buyer
  can take most of the sale, and choose which items by buying at the right time.

### Where the parameters take effect

The parameters are used once: `setup/setup.ts terms` writes them into the terms, entry 0 of the feed. After that
the feed is the only source. The signer reads its terms from the feed (and checks only that they are consistent);
it never reads `parameters` from the collection config, and it has no terms of its own to compare. Changing
`parameters` in the collection config after the feed exists changes nothing. What protects buyers from a feed with
other terms is the site's pinned terms ([INTEGRATION.md](INTEGRATION.md)): the site opens the sale only for the
terms it shipped with.

Tools find the collection config in this order: `--collection <file>` (setup and order tools), a site entry point
that calls `setCollection(config)`, then the file named by `PINS_SALE_COLLECTION`.

## Settings

Every setting is `<NAMESPACE>_<NAME>`. The namespace is `PINS` unless a site's own entry point calls
`setEnvNamespace("SHOP")` before it loads the engine, which gives `SHOP_SALE_STORE` and so on, and units named
`shop-sale-signer`. The table uses the default namespace.

| Setting | Used by | Meaning |
| --- | --- | --- |
| `PINS_SALE_NETWORK` | signer, CLI | `regtest`, `testnet4` or `mainnet`. Named apart from the explorer's and indexer's `PINS_NETWORK`; `setEnvNamespace(name, { network: "NETWORK" })` picks `<NAMESPACE>_NETWORK` instead |
| `PINS_SALE_COLLECTION` | signer, CLI, tools | Path of the collection config |
| `PINS_SALE_STORE` | signer, CLI | The signer's folder on an encrypted volume: feed, journal, items, cold signatures, lock |
| `PINS_SALE_SOCKET` | signer, site | The Unix socket the site connects to |
| `PINS_SALE_UNSOLD_ADDRESS` | signer | Required, no default: the creator's cold P2MR address for the unsold items. Never `S_item` or the revenue address |
| `PINS_SALE_SCAN_FROM` | signer | Height the sale opened; earlier blocks are not read |
| `PINS_SALE_ORDER_SHA256` | signer, CLI | Required: the order digest that `setup/order.ts` printed |
| `PINS_SALE_WORKERS` | signer | Signing threads, 1 to 16 (default 3) |
| `PINS_SALE_PARALLEL` | signer | Commitments signed at once, 1 to 64 (default: the worker count) |
| `PINS_SALE_ADMISSION_MARGIN` | signer | Safety factor of admission control, 1 to 10 (default 2); it can only make admission stricter |
| `PINS_SALE_STOPPED` | signer | `1` after the kill switch: no hot key is loaded, open commitments are refunded |
| `PINS_SALE_NODE_PORT` | signer, CLI | RPC port of the signer's own node; the network's default port is refused |
| `PINS_SALE_NODE_DATADIR` | signer, CLI | Absolute data directory of that node |
| `PINS_SALE_NODE_COOKIE` | signer, CLI | Optional absolute path of the node's cookie file |
| `PINS_RPC_URL`, `PINS_RPC_COOKIE_FILE`, `PINS_RPC_CONF` | site only | The site's node. The signer refuses to start if they are set in its environment |

Credentials of the signer (systemd `LoadCredential=`): `sale-hot-key` (64 bytes as hex, not read when stopped) and
`sale-server-secret` (32 bytes as hex).

## Deployment names

The units in `deploy/` use these names; change them together if you change any:

| Name | What |
| --- | --- |
| `pins-sale` | The signer's user and group |
| `qbit-sale-node` | The node's user; its cookie is group-readable by `qbit-sale-cookie` only |
| `sale-site` | The site's group: may connect to the socket, nothing else |
| `/srv/sale-store`, `/srv/sale-node` | The signer's store (encrypted volume, 0700) and the node's data |
| `/etc/pins-sale/sale-signer.env`, `/etc/pins-sale/collection.json` | Settings and collection config, owned by root and not writable by `pins-sale` |
| `/etc/pins-sale/credentials/` | The two credentials, root-only |
| `/opt/pins` | A checkout of this repository at a release tag, with `npm ci` run |
