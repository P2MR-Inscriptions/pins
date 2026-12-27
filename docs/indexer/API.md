<!-- SPDX-License-Identifier: Apache-2.0 -->

# Indexer HTTP API

Read-only JSON API for the reference PINS indexer. It listens on `127.0.0.1` only.
Every response sets:

- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: default-src 'none'; sandbox`
- `Cache-Control: no-store`

A response to a request the API handles also carries `X-Indexed-Tip: <height>:<hash>`, the tip the answer was computed for. It is absent while the index is empty. See [Reading a whole list](#reading-a-whole-list).
The header and the body of one response are always of the same tip, and that tip is always one the indexer has committed to its database. See [Reads while a block is indexed](#reads-while-a-block-is-indexed).

`/content/:id` uses the P2MR Inscription's recorded content type instead of JSON. Those bytes are not executed.
A recorded content type that is not a plain header value (empty, or with a control or non-ASCII character) is served as `application/octet-stream`. `/inscription/{id}` still shows the recorded value.

### Content type and body in the record

Field 1 of a P2MR Inscription is raw bytes (PINS-1 §5.1.1), and the indexer keeps it as the bytes the envelope carries. `/inscription/{id}` and the rows of `/inscriptions` show it twice:

- `contentTypeHex` is the bytes of the first field 1 value, in lowercase hex, unaltered. It is `""` when the P2MR Inscription has no field 1. This is the value that the state hash covers (PINS-2 §4.4) and that a content type comparison uses. A client that has to know exactly what was inscribed reads this key.
- `contentType` is the same bytes decoded as UTF-8 for display (a byte that is not valid UTF-8 becomes U+FFFD, and a leading byte order mark is kept). It is for a person to read. Two different byte strings can show the same `contentType`, and `contentTypeHex` tells them apart.
- `bodySha256` is the SHA-256 of the body and `bodyLength` its length in bytes. The body itself is not part of the record; `/content/{id}` serves it.

The indexer does not hold the bodies in memory. A P2MR Inscription keeps its body in memory only until the block that created it is committed, and the body is then read from the SQLite store when it is asked for (`/content/{id}`, and the leaf list of a collection once per collection view). Authenticity and the price check use `bodySha256` and `bodyLength`, which the record already has. The stored data and every answer are the same as before; only the memory the process needs for them differs.

A request whose `Host` header is not `127.0.0.1`, `localhost` or `[::1]` (any port) gets `403`. That keeps a web page on another site from reading the API through DNS rebinding. Behind a reverse proxy that passes its own host name, start the indexer with `--allow-host name[,name]`. A path with a bad percent escape, such as `/content/%zz`, gets `400`.

The sale field is always `waiting_for_wallet`. The sale stays closed until a wallet can complete a pre-signed `0x83` offer (`docs/guides/SALE-AND-TRADE.md#wallet-support`). The indexer does not use an online sale key.

## Find a P2MR Inscription you just inscribed

The indexer reads a block when its node has it, so a new P2MR Inscription shows after its reveal is confirmed (on regtest, after you mine a block, and within `--poll` seconds). Three ways to find it:

```bash
INDEXER=http://127.0.0.1:8787
curl -s "$INDEXER/inscription/<txid>i0"                 # by id
curl -s "$INDEXER/inscriptions?owner=<address>&limit=5"  # by the address you sent it to
curl -s "$INDEXER/inscriptions?limit=5&offset=0"        # all of them, by number
```

- The id of a single P2MR Inscription is the txid of its reveal followed by `i0`; `plan --single` prints it. The id of a collection's genesis is the first txid of the `reveals` list that `broadcast` prints, followed by `i0`. An item's id is the txid of its reveal and the position of the item in it, `i1`, `i2` and so on.
- `owner` is an address of the network the indexer follows (`qbrt1…` on regtest). It matches the address of the output where the P2MR Inscription is now, so it follows a trade.
- `/inscription/{id}` answers `404` while the reveal is not confirmed or indexed. `/status` has `height` and `inscriptions`, to see that the indexer has caught up with your node.
- `location.state` is `located` (with `txid`, `vout` and `offset`) while the P2MR Inscription sits in an output, and another value (for example `burned`, `unbound` or `lost`) when it does not. `/output/{txid}:{vout}` lists what an output holds and says whether the indexer knows the output ([Output](#output)).
- On a chain with more than one collection, `/collection` and `/pieces` answer for the genesis given with `--genesis` only. Everything else is not limited by it. Without `--genesis` they use the first valid genesis in chain order, which anyone can inscribe, so set it in production.

The explorer shows the same: [regtest guide, section 8](../guides/REGTEST.md#8-find-what-you-inscribed).

## OpenAPI

```yaml
openapi: 3.0.3
info:
  title: PINS indexer
  version: "1"
paths:
  /status:
    get:
      summary: Tip height and hash, state hash, P2MR Inscription count, undo rows, the activation height the database started from, the standards the indexer implements, and the schema texts it reads
      responses:
        "200":
          description: Indexer status
  /inscription/{id}:
    get:
      summary: One P2MR Inscription by id (`<txid>i<n>`)
      parameters:
        - in: path
          name: id
          required: true
          schema: { type: string }
      responses:
        "200": { description: P2MR Inscription }
        "400": { description: Bad percent escape in the path }
        "404": { description: Missing }
  /inscriptions:
    get:
      summary: P2MR Inscriptions by number, optionally filtered by owner address. Every row unless limit is given.
      parameters:
        - in: query
          name: owner
          schema: { type: string }
        - in: query
          name: offset
          schema: { type: integer, minimum: 0, default: 0 }
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 1000 }
        - in: query
          name: sort
          schema: { type: string, enum: [latest] }
          description: Optional. latest lists by created height, created index, n and number, descending. Omitted, the list is by number.
        - in: query
          name: txid
          schema: { type: string, pattern: "^[0-9a-f]{64}$" }
          description: Optional. The P2MR Inscriptions created by this transaction. 64 lowercase hex digits.
        - in: query
          name: locTxid
          schema: { type: string, pattern: "^[0-9a-f]{64}$" }
          description: Optional. The P2MR Inscriptions that sit in an output of this transaction. 64 lowercase hex digits.
        - in: query
          name: createdHeight
          schema: { type: integer }
        - in: query
          name: number
          schema: { type: integer }
      responses:
        "200": { description: "List with total, offset and limit" }
        "400": { description: Bad offset, limit, createdHeight or number, or a txid or locTxid that is not 64 lowercase hex digits }
  /output/{outpoint}:
    get:
      summary: What the indexer knows about one output, and the P2MR Inscriptions at it, by number. Every row unless limit is given.
      parameters:
        - in: path
          name: outpoint
          required: true
          description: "`<txid>:<vout>`. The txid is 64 lowercase hex digits. The vout is a whole number in digits without a leading zero, from 0 to 4294967294."
          schema: { type: string, pattern: "^[0-9a-f]{64}:(0|[1-9][0-9]{0,9})$", example: "0000000000000000000000000000000000000000000000000000000000000000:0" }
        - in: query
          name: offset
          schema: { type: integer, minimum: 0, default: 0 }
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 1000 }
      responses:
        "200": { description: "outpoint, known, spent, total, offset, limit and the P2MR Inscriptions at that output. An output the indexer has no record of is 200 with known false." }
        "400": { description: Bad percent escape in the path, a malformed outpoint, or bad offset or limit }
  /pieces:
    get:
      summary: One page of collection pieces. offset is the first index, limit is 1 to 1000 (default 100). authentic=1 returns only pieces the indexer marks authentic.
      parameters:
        - in: query
          name: offset
          schema: { type: integer, minimum: 0, default: 0 }
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 1000, default: 100 }
        - in: query
          name: authentic
          schema: { type: string, enum: ["1"] }
      responses:
        "200": { description: Page }
        "400": { description: Bad offset or limit }
  /pieces/{n}:
    get:
      summary: Collection piece n, authenticity, location, and finality
      parameters:
        - in: path
          name: n
          required: true
          schema: { type: integer }
      responses:
        "200": { description: Piece }
        "404": { description: Outside the collection }
  /collection:
    get:
      summary: Genesis, supply, sale status, priceStatus, and the verified order when a seed is revealed
      responses:
        "200": { description: Collection }
  /content/{id}:
    get:
      summary: Raw P2MR Inscription body
      parameters:
        - in: path
          name: id
          required: true
          schema: { type: string }
      responses:
        "400": { description: Bad percent escape in the path }
        "404": { description: Missing }
        "200":
          description: Body bytes
          content:
            application/octet-stream:
              schema: { type: string, format: binary }
  /names:
    get:
      summary: First-come, first-served collection names (pins-name-fcfs/1), a derived view. Exactly one of name, key, keyHash or genesis, or none for the list of first claimants.
      parameters:
        - in: query
          name: name
          schema: { type: string }
          description: Optional. A name, percent-encoded UTF-8. The server computes its key. At most 2,048 UTF-8 bytes.
        - in: query
          name: key
          schema: { type: string }
          description: Optional. A canonical name key (pins-name-key/1), percent-encoded UTF-8. A key that is not canonical is 400. At most 2,048 UTF-8 bytes.
        - in: query
          name: keyHash
          schema: { type: string, pattern: "^[0-9a-f]{64}$" }
          description: Optional. The key hash of a name key, 64 lowercase hex digits.
        - in: query
          name: genesis
          schema: { type: string }
          description: Optional. The id of a collection genesis, for its name status.
        - in: query
          name: offset
          schema: { type: integer, minimum: 0, default: 0 }
          description: List only.
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 500, default: 100 }
          description: List only.
        - in: query
          name: laterOffset
          schema: { type: integer, minimum: 0, default: 0 }
          description: With name, key or keyHash. Pages the later geneses of that key.
        - in: query
          name: laterLimit
          schema: { type: integer, minimum: 1, maximum: 500, default: 100 }
          description: With name, key or keyHash. Pages the later geneses of that key.
      responses:
        "200": { description: "Name status, genesis name status, or a page of first claimants in chain order" }
        "400": { description: "Bad percent escape, invalid UTF-8, an unknown or repeated parameter, a parameter without =, more than one of name, key, keyHash and genesis, a key that is not canonical, a bad keyHash or genesis, a name or key too long, or offset, limit, laterOffset or laterLimit outside its range" }
        "404": { description: "A genesis that is unknown, not a valid collection genesis, or below the activation height" }
  /inscription/{id}/activity:
    get:
      summary: Activity history of one P2MR Inscription, newest first
      parameters:
        - in: path
          name: id
          required: true
          schema: { type: string }
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
        - in: query
          name: before
          schema: { type: string }
          description: Optional. A page token. Returns the events strictly older than it.
      responses:
        "200": { description: Page of events }
        "400": { description: Bad percent escape in the path, a malformed id, limit or before, or an unknown or repeated parameter }
        "404": { description: The id names no P2MR Inscription at the tip }
        "503": { description: history not available }
  /address/{address}/activity:
    get:
      summary: Activity history of one holder address, newest first
      parameters:
        - in: path
          name: address
          required: true
          schema: { type: string }
          description: "A bech32m P2MR address of the network, or script: and lowercase hex."
        - in: query
          name: address
          schema: { type: string }
          description: Refused with 400 when the address is also given in the path.
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
        - in: query
          name: before
          schema: { type: string }
        - in: query
          name: direction
          schema: { type: string, enum: [all, received, sent], default: all }
      responses:
        "200": { description: "Page of events. A well-formed address that was never a holder has no events." }
        "400": { description: Bad percent escape in the path, a malformed address, limit, before or direction, an unknown or repeated parameter, or an address given both in the path and with ?address= }
        "503": { description: history not available }
  /address/activity:
    get:
      summary: Activity history of one holder address given as a query parameter, newest first
      parameters:
        - in: query
          name: address
          required: true
          schema: { type: string }
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
        - in: query
          name: before
          schema: { type: string }
        - in: query
          name: direction
          schema: { type: string, enum: [all, received, sent], default: all }
      responses:
        "200": { description: Page of events }
        "400": { description: A missing or malformed address, limit, before or direction, or an unknown or repeated parameter }
        "503": { description: history not available }
  /activity:
    get:
      summary: The whole activity history in chain order, for a local or internal static export that reads the indexer directly. Not for a public worker, proxy or website.
      parameters:
        - in: query
          name: limit
          schema: { type: integer, minimum: 1, maximum: 1000, default: 1000 }
        - in: query
          name: after
          schema: { type: string }
          description: Optional. A page token. Returns the events strictly newer than it.
      responses:
        "200": { description: Page of events }
        "400": { description: A malformed limit or after, or an unknown or repeated parameter }
        "503": { description: history not available }
```

## Reading lists

Three endpoints return lists: `/inscriptions` (the path is fixed; it lists P2MR Inscriptions), `/output/{outpoint}` and `/pieces`. They share one rule, so a client written for one works on the others.

| Query parameter | Meaning |
|---|---|
| `offset` | Index of the first row. A whole number from 0. Default 0. |
| `limit` | Number of rows. A whole number from 1 to 1000. |

- **Digits only.** `1e1`, `0x10`, `-1`, `1.5`, ` 5` and an empty value are refused with `400` and `{ "error": "offset must be a whole number from 0 and limit a whole number from 1 to 1000" }`. A `limit` of 1001 or more is refused too: it is never cut down to 1000 without saying so.
- **The answer says what it holds.** Every list answer has `total` (the rows of the whole list, after the `owner` or `authentic` filter, or the other `/inscriptions` filters when they are set), `offset`, and `limit` (the limit that applied, or `null` when the request set none). The rows are under `inscriptions` (`/inscriptions`, `/output/{outpoint}`) or `pieces` (`/pieces`). An `offset` at or past `total` gives an empty list and the same `total`.
- **Order.** `/inscriptions` and `/output/{outpoint}` list by P2MR Inscription number, `/pieces` by piece number. The order does not change between two pages read at the same tip. `/inscriptions` also accepts `sort=latest` (created height, created index, n, then number, all descending). When that key and the optional filters `txid`, `locTxid`, `createdHeight` and `number` are omitted, the list is the same as before. `txid` and `locTxid` must be exactly 64 lowercase hex digits; anything else is `400` with `{ "error": "txid and locTxid must be 64 lowercase hex digits" }`, so a filter never matches more than one txid.
- **With no `limit`.** `/pieces` gives 100 rows. `/inscriptions` and `/output/{outpoint}` give every row. A list is never cut short without a `total` to say so. The whole list is not bounded: for the public example (10,002 P2MR Inscriptions) it is 14.7 MB, and it grows with the chain. New code should always send `limit`. `limit=1000` is a good page.
- **Keys.** The existing keys are unchanged. `total`, `offset` and `limit` were added to `/inscriptions` and `/output/{outpoint}`; `/pieces` had them. `/output/{outpoint}` also has `known` and `spent` ([Output](#output)).

```
GET /inscriptions?owner=<address>&offset=0&limit=2
{ "total": 5, "offset": 0, "limit": 2, "inscriptions": [ { "id": "…i0", "number": 0, … }, { "id": "…i1", "number": 1, … } ] }
```

### Reading a whole list

A block can arrive between two pages, and then the list may have changed. Every answer carries `X-Indexed-Tip` (`<height>:<hash>`), so a client can tell without another request: if the value differs from the first page, start again. A complete read:

```js
// Reads every row of a list endpoint at one tip. `key` is "inscriptions" or "pieces".
async function readAll(base, path, key) {
  for (;;) {
    const rows = [];
    let tip = null;
    let total = 0;
    let moved = false;
    do {
      const response = await fetch(`${base}${path}?offset=${rows.length}&limit=1000`);
      const body = await response.json();
      const seen = response.headers.get("x-indexed-tip");
      if (tip !== null && seen !== tip) { moved = true; break; }
      if (body[key].length === 0 && rows.length < body.total) throw new Error("the list did not add up");
      tip = seen;
      total = body.total;
      rows.push(...body[key]);
    } while (rows.length < total);
    if (!moved) return rows;
  }
}
```

The explorer keeps a preview of the latest 1000 P2MR Inscriptions (`/inscriptions?offset=0&limit=1000&sort=latest`) and reads further rows from the indexer as a page is requested. It still uses `X-Indexed-Tip` and drops a preview whose tip moved. An answer with no `total` is the whole list.

## Output

`GET /output/{txid}:{vout}` says what the indexer holds at one output. It tells an output that holds nothing from an output the indexer has never heard of, because a client that takes the second for the first would sign a trade it did not check.

```
GET /output/<txid>:0?limit=1000
{ "outpoint": "<txid>:0", "known": true, "spent": false, "total": 1, "offset": 0, "limit": 1000, "inscriptions": [ { "id": "…i0", "location": { "state": "located", "txid": "<txid>", "vout": 0, "offset": "0" }, … } ] }
```

| Key | Meaning |
|---|---|
| `outpoint` | The outpoint in its one canonical form. |
| `known` | `true` when the indexer has a record of the output: it was created in a block the indexer read (or it holds a P2MR Inscription), and it was not spent so long ago that the indexer dropped it. `false` when it has no record. |
| `spent` | `false` for a known output that is unspent, `true` for a known output that a block spent, `null` when `known` is `false`. A spent output is listed only while the indexer can still roll back the block that spent it (`undoBlocks` in `/status`), then it becomes unknown. |
| `total`, `offset`, `limit`, `inscriptions` | The P2MR Inscriptions at the output, paged like every list ([Reading lists](#reading-lists)). Empty for an output that holds none and for a spent or unknown one. |

- **Unknown is not empty.** An unknown output is `200` with `known: false`, `spent: null` and an empty list. It is not an error, because an output that the indexer does not follow is a normal question (an output created before the indexer's activation height, a txid that does not exist, an output spent long ago). A known output that holds no P2MR Inscription is `200` with `known: true` and an empty list. A program that needs to be sure an output holds no P2MR Inscription accepts only `known: true`. The reference check of the trade library does so: it takes `known: false` as "not checked" and does not sign ([packages/sale](../../packages/sale/README.md)).
- **The outpoint is checked.** The txid must be exactly 64 lowercase hex digits and the vout a whole number in plain decimal: `0`, or digits with no leading zero, no sign, no `0x`, no exponent and no space, at most 4294967294. Anything else is `400` with `{ "error": "outpoint must be <txid>:<vout>, … }` and is never read as another output. An escaped colon (`%3A`) is the same outpoint. Uppercase hex is refused, not folded to lowercase, so two spellings never name one output.
- **`offset` and `limit`** take the rule of [Reading lists](#reading-lists). A page that starts after the first row, or that is shorter than `total`, is not the whole list: read all of it (`limit=1000` covers 1000 rows).
- **An answer without `known`** is not an `/output` answer. The library of `packages/sale` refuses it, so it is never read as "nothing here".

## Collection names

`GET /names` answers the first-come, first-served collection names (`pins-name-fcfs/1`). It is a derived view: it changes no P2MR Inscription, no number and no state hash. Among the valid collection geneses of the active chain at or after the activation height (161,948 on mainnet, 0 on testnet4 and regtest), the first one in chain order (block height, transaction position, envelope index) whose name key equals a key is the first claimant of that key. Both collection schemas, `pins-collection/1` and `pins-collection/2`, share one name space. A later valid genesis with the same key stays a valid collection and is addressed by its genesis ID. The mempool is not included. The registry is kept per tip, named by the height, the block hash and the state hash, and computed again when the tip changes, including a reorg to another branch of the same height. Every query parameter is checked before the registry is read. The view is computed from the stored P2MR Inscriptions, so after a reorg it equals the view of the new active chain. It adds no table to the database.

The name key is `pins-name-key/1`, computed from tables pinned to Unicode 17.0.0: NFKC, the lower case of each code point with no context rule, NFKC, remove every White_Space code point, NFKC, then replace U+03C2 by U+03C3. Look-alike characters are not folded: a Cyrillic "а" in "Flаtbits" gives a different key from "flatbits", and both names can have a first claimant. Invisible characters stay in the key. Names are untrusted on-chain text: a client shows them as plain text, isolated from the surrounding text direction, with invisible characters shown as codes, and shows the genesis ID next to the name.

| Request | Answer |
|---|---|
| `/names?name=<percent-encoded UTF-8>` | The status of the name. The server computes the key. |
| `/names?key=<percent-encoded UTF-8 key>` | The status of a key. The key must be canonical (its own key); otherwise `400`. |
| `/names?keyHash=<64 lowercase hex>` | The status of a key hash: SHA-256 of `pins-name-key/1`, one zero byte, and the key in UTF-8. The key `flatbits` has key hash `4f2a5faf0bf7fdfa79ea88923ba9330011e69918af8c97cb7644227fd7ecd5d8`. |
| `/names?genesis=<id>` | The name status of one genesis: `first`, `later` or `unkeyed`. For `later`, `firstClaimant` is the first claimant of the same key. The full name and key are returned. |
| `/names`, `/names?offset=&limit=` | The first claimants, in chain order, paged. |

`GET /names` lists keyed first claimants only: one row per key, the first valid genesis in chain order with that key. It does not list later geneses except as the `later` page of one lookup, and it does not list unkeyed geneses. A published list of every valid genesis, such as the static export of a collection site, is built from `registryOf` directly (`packages/indexer/names.ts`), whose `geneses` holds every valid genesis at or after the activation height, later and unkeyed ones included, in chain order.

Exactly one of `name`, `key`, `keyHash`, `genesis`, or none, is given. `laterOffset` and `laterLimit` page the later geneses of one key and work with `name`, `key` and `keyHash`, so the later geneses of a very long name can be paged by its key hash. `offset` and `limit` are only for the list.

- `name` and `key`: at most 2,048 UTF-8 bytes after decoding, and the whole request target at most 8,192 bytes; otherwise `400`, "name too long for this route; use keyHash".
- `limit` and `laterLimit`: default 100, from 1 to 500. `offset` and `laterOffset`: from 0. Outside the range: `400`.
- A bad percent escape, invalid UTF-8, an unknown or repeated parameter, a parameter without `=`, or a bad `keyHash` or `genesis`: `400`. A `genesis` that is unknown, not a valid genesis, or below the activation height: `404`.
- In list answers and lookups, a name or key longer than 64 code points is cut at 64 code points and marked `nameCut` or `keyCut`. `GET /names?genesis=<id>` returns the full name and key.

Status words: for a name, `claimed`, `unclaimed`, or `unkeyed` (the query has an empty key). For a genesis, `first`, `later`, or `unkeyed`. Each genesis carries `confirmations` and `final`: `final` is `true` from 6 confirmations. A name status is not final before 6 confirmations.

A lookup by `name`, `key` or `keyHash` returns the input as given in `query`, beside the computed `key`. Every answer carries `rule`, `keyVersion`, `unicodeVersion` and `tip` (`height` and `hash`). A client treats an answer with a missing or different `rule` or `keyVersion` as "not checked", never as "unclaimed". Every response carries `Cache-Control: no-store`.

## Status

`/status` answers:

| Key | Meaning |
|---|---|
| `network`, `chain` | The network the indexer follows and the chain name of its node. |
| `height`, `hash` | The tip. `-1` and `null` while the index is empty. |
| `stateHash` | The digest of the state at the tip. See [State hash](#state-hash). |
| `inscriptions` | The number of P2MR Inscriptions indexed. |
| `undoBlocks` | The blocks the undo log can still roll back. |
| `activationHeight` | The height the database started from, or `null`. |
| `history` | The activity history: `{ available, complete, coveredFrom }`. See [Activity history](#activity-history). |
| `standards` | The standards of [docs/specs](../specs/README.md) this indexer implements. |
| `schemas` | The `schema` texts of the records it reads from field 5. |

```
"standards": [ { "id": "PINS-1", "version": "1.1.0" }, { "id": "PINS-2", "version": "1.0.0" }, { "id": "PINS-3", "version": "1.0.0" }, { "id": "PINS-4", "version": "1.1.0" }, { "id": "PINS-5", "version": "1.4.0" } ],
"schemas": { "collection": "pins-collection/1", "price": "pins-price/1", "leafList": "pins-leaflist/1", "saleReveal": "pins-sale-reveal/1", "close": "pins-close/1" }
```

- **`standards`** lists PINS-1 to PINS-5. PINS-6 (trades between wallets and marketplaces) is not listed, because the indexer reads no PSBT. `version` is the version line of the document. Every change to a document is recorded in [docs/specs/CHANGELOG.md](../specs/CHANGELOG.md). A client that depends on a standard should check that its id is in the list and read the changelog when the version changes. The list comes from `STANDARDS` in `packages/protocol/index.mjs`, and a test compares it with the index and the version line of every document.
- **`schemas`** are the texts the indexer accepts. These carry a version (`/1`), which is how a record format would change. `collection` and `price` are the launch texts unless the indexer was started with a rehearsal `--schema`. `leafList`, `saleReveal` and `close` are fixed. A record with another schema text is ignored, as PINS-5 says.

## Activity history

The indexer records every reveal and every move of a P2MR Inscription, and serves that history on four routes. Only confirmed blocks are recorded: there are no unconfirmed events.

```
GET /inscription/{id}/activity?limit=25&before=<token>
GET /address/{address}/activity?limit=25&before=<token>&direction=all|received|sent
GET /address/activity?address=<address>&limit=25&before=<token>&direction=all|received|sent
GET /activity?limit=1000&after=<token>
```

One event is one reveal (`kind: "inscribed"`) or one move (`kind: "moved"`). A bit paid as a fee and placed by the coinbase of the same block is one event, with `viaFee: true`.

### Answers

An answer of `/inscription/{id}/activity` has `id` and `number` at the top. An answer of an address route has `address` and `direction`. Every answer has:

| Key | Meaning |
|---|---|
| `tip` | `{ height, hash }` of the tip of this answer, the same as `X-Indexed-Tip`. |
| `history` | `{ complete, coveredFrom }`. `complete: true` means the history covers the activation height through `tip`. When it is `false`, `coveredFrom` is the first block covered, or `null` when that block is not known or is above the tip. |
| `total` | The number of events for this request, or `null` when `history.complete` is `false`. |
| `limit` | The limit used. |
| `next` | The page token of the next page, or `null` on the last page. It is the token of the last event of this page. |
| `events` | The events, newest first on the item and address routes, in chain order on `/activity`. |

Each event has `height`, `eventIndex` (its place in the block, from 0), `event`, `kind`, `blockHash`, `time` (header time in seconds, or `null`), `confirmations`, `txid`, `txIndex`, `txCount` (`null` when not known), `vin`, `viaFee`, `endState`, `from` and `to`.

- `event` is `inscribed` for a reveal, whatever its end. For a move it is `transferred`, `self` (same holder), `burned` or `lost`.
- `endState` is `burned`, `lost` or `unbound` when `to` is not located, otherwise `null`.
- `from` is `null` for a reveal. `to` is always present. A side is `{ state, txid, vout, offset, address, script }`. `address` is the holder, a bech32m address or `script:<hex>`, or `null` when there is none. A burn keeps the `OP_RETURN` output in `txid`, `vout` and `offset`.
- When `viaFee` is `true`, the event also has `coinbaseTxid`, `txFeeOffset` and `coinbaseOffset`.
- An event of an address or of `/activity` also has `id` and `number` of its P2MR Inscription.
- An event of an address also has `direction` (`inscribed`, `received`, `sent` or `self`) and `otherAddress` (the other holder, or `null`).

`direction=received` lists events that end at the address, reveals included, without self-moves. `direction=sent` lists events that leave the address, moves to burned or lost included, without self-moves. `all` lists both, and a self-move once. `total` follows the same filter.

### Page tokens

A page token is `<height>.<event_index>` of an event. The item and address routes read newest first, so `before` returns the events strictly older than the token. `/activity` reads in chain order, so `after` returns the events strictly newer than it. `(height, event_index)` is the same on every replay and in every rebuilt file, so a token stays valid after a restart, a reorg of newer blocks, or a switch to a rebuilt file.

Events inside a block are ordered by transaction, moves before reveals, moves by input index, offset in the spent output and number, reveals by input and envelope order, and the events placed by the coinbase last, by paying transaction.

### Inputs

| Input | Rule |
|---|---|
| `id` | 64 lowercase hex digits, `i`, and a canonical decimal index of at most 10 digits. |
| `address` | A bech32m P2MR address of the network (all uppercase accepted), or `script:` and lowercase hex of even length. `script:5220…` (a P2MR output, which has an address) and `script:6a…` (`OP_RETURN`, never a holder) are refused. |
| `limit` | Digits, 1 to 100 on the item and address routes (default 25), 1 to 1000 on `/activity` (default 1000). |
| `before`, `after` | A page token, each part 1 to 15 digits. |
| `direction` | `all`, `received` or `sent`. |

Any other value, an unknown parameter, a repeated parameter, and an address given both in the path and with `?address=` are answered `400`. An id that names no P2MR Inscription at the tip is `404`. A well-formed address that was never a holder is `200` with no events.

### Empty, partial and unavailable

- `200` with no events and `history.complete: true`: no activity, up to the index tip.
- `history.complete: false`: some older activity is missing. This happens for a database written before the history existed, or written later by an older version (1.4.0, 1.5.0 or 1.6.0). Such a file records new blocks from a known height, and the history stays partial until the index is built again into a new database file.
- `503` `history not available`: the file has no history, has an unknown history rule, or was written by another version and not opened for writing since.

Every answer of these routes, errors included, has `Cache-Control: no-store`.

### Bulk route

`GET /activity` returns the whole history, up to 1000 events per request. It is for a local or internal static export that reads the indexer directly. Do not expose it through a public worker, proxy or website. It follows the same input checks, snapshot and `no-store` rules as the other history routes. An export that reads it in several requests should stop or start again if `X-Indexed-Tip` changes between requests.

## Caching

The indexer keeps the answer of the costly reads until the tip changes, so a gallery or an explorer polling it does not make it recompute the collection for every request:

- the collection view, used by `/collection`, `/pieces` and `/pieces/{n}`;
- each `/inscriptions` and `/output/{outpoint}` answer, keyed by the path and query at that tip. The list is not precomputed in full.

The key is the tip: its height, block hash and state hash. The state changes only when a block is applied or disconnected, and either one changes the tip. So the first request after a new block, or after a reorg (even one that ends at the same height with another block), computes the answer again, and the others share it. One tip is kept at a time and nothing is written to disk. For one tip, at most 1,000 `/inscriptions` and `/output` answers are kept, and at most 32 Mi characters of them: past either limit the one used least recently is dropped and computed again when it is asked for. The collection view does not count and stays. The items of the collection are read and checked again only when a block since the last read created or moved a P2MR Inscription, or left the chain. For any other block the view is made from the items that are kept, with the new confirmations and sale order. The attributes of the items are kept with them, so `/pieces` and `/pieces/{n}` read no row for them. The undo entries tell which blocks changed something; when one of them is no longer kept, the items are read again. The answers are the same as without the cache: on the mainnet replay to block 171486, `/collection`, `/pieces`, the rows of `/inscriptions` and `/status` (apart from the keys added here) are byte for byte what the version before returned, when the new optional query keys are omitted. `/status`, `/inscription/{id}` and `/content/{id}` are not cached: they read the store directly, as before. `Cache-Control: no-store` is for the client's own cache and is unchanged. A program that embeds the indexer and changes `store.indexer` other than by `commit`, `disconnect` or `resync` would see stale answers until the next block, and stale `/collection` and `/pieces` answers until a block creates or moves a P2MR Inscription.

Measured on the mainnet replay to block 171486 (10,002 P2MR Inscriptions, 10,000 collection pieces), one machine: `/collection` and `/pieces` took about 410 ms for every request before. The first request at a tip takes the same time, and the following ones 1 to 3 ms. A whole `/inscriptions` answer is 14.7 MB and takes about 80 ms to serialize. Eleven pages of 1000 take about 140 ms in all, and each page 6 to 7 ms.

## Reads while a block is indexed

The indexer process runs three threads on one SQLite file (`packages/indexer/service.ts`):

- the **sync thread** is the only one that writes: it follows the node and commits blocks;
- the **collection thread** answers `/collection`, `/pieces` and `/pieces/{n}`, one request at a time. The collection view reads and checks every item, about 0.7 seconds for 10,000 of them, after a block that created or moved a P2MR Inscription. After any other block it takes a few milliseconds;
- the **main thread** listens and answers every other route.

So a block, a long catch-up after a pause, or the collection view does not hold up `/status`, `/output/{outpoint}`, `/inscriptions`, `/inscription/{id}` or `/content/{id}`. A request for the collection view waits for the view of its own tip. Give it a longer time limit than the others. If more than 1,000 requests wait for the collection thread, a further one gets `503`: ask again later.

**One committed tip per answer.** The two threads that answer have read-only connections, and each answer is made inside one read transaction. The tip in `X-Indexed-Tip` and every row of the body come from that transaction. A block that is committed meanwhile shows in the next answer and never in half of this one. Blocks that are applied but not committed yet are not visible to a read-only connection, so no answer can show a tip that a crash would take back. After a pause the indexer commits up to 64 blocks at once, and the tip then moves by that many.

Two requests can be answered at two tips. An answer of `/collection` that began before a block stays the answer of the tip it names, even when `/status` already shows the next one. Compare `X-Indexed-Tip` when you put answers together.

**When something fails.** The threads stop together. If the sync thread fails (the node is of another chain, a reorg is deeper than the undo log, the disk is full), or if either thread ends for another reason, the process closes the listener, drops every connection, prints the reason and exits with `1`. It does not go on serving a tip that is no longer followed. A client that gets no answer knows nothing: it must not read that as an output that holds nothing. While node calls fail and are retried ([Sync](#sync)), the last committed tip stays the answer, and `/status` names it.

**When it is stopped.** `SIGTERM` or `SIGINT` closes the listener, waits for the answers in progress, commits the blocks already applied, closes the database and exits with `0`, within ten seconds. After ten seconds the open batch is dropped, as in a crash, and the next start goes on from the last committed block.

A program that embeds the API with `startApi(store)` on the store that also writes has one thread and one connection: a read then sees the blocks of an open batch. Pass a store opened with `readOnly: true` to get the guarantees above.

## State hash

`/status` returns `stateHash`, the SHA-256 of a canonical text snapshot after the tip block. Two indexers that follow the same chain to the same tip produce the same digest. The digest includes the tip, so it changes with every block, and two digests are comparable only when both indexers are at the same tip. The text starts with one line `block <height> <hash>` for the tip. Then comes one line per P2MR Inscription, sorted by P2MR Inscription number, and it is hashed as it is. The exact text, every field and the escape of the content type are defined in [PINS-2 §4.4](../specs/PINS-2.md#44-state-hash), and `docs/specs/vectors/state-hash.json` has examples. The digest is the SHA-256 of that whole text at every block. Unchanged line bytes are reused so the text is not re-encoded, but the hash still covers the whole preimage. That cost grows with the number of P2MR Inscriptions and cannot be bounded without changing the digest.

**What the digest covers.** For each P2MR Inscription it covers: the number, the id, the SHA-256 of the body, the content type (the bytes of field 1, with a line feed written `%0a` and `%` written `%25`), the location (`txid:vout:offset`, or `unbound`, `lost`, and the other non-located states), the owner address, the height at which the P2MR Inscription was last placed, and its flags. The location already includes the effect of a pointer field (field 2), and the flags include a bad pointer. `/pieces/N` and `/inscription/id` both send `location.script` and `ownerScript` as lowercase hex. A located script is not a JSON object of byte indexes. `ownerAddress` is the address of that same script.

**What it does not cover.**

- **Metadata and other field values.** The bytes of field 5 (metadata) and the values of the other fields are not in the digest. Two indexers that read an item's metadata differently can have the same `stateHash`. Metadata is optional in a P2MR Inscription, and a P2MR Inscription without it is as valid as one with it.
- **Where metadata is bound instead.** For an item of a collection, the metadata is part of the item's Merkle leaf (PINS-5 §5.1), which is compared with the collection's Merkle root. So for an authentic item, the metadata is fixed by the root: a different field 5 would not match the leaf and the item would not be authentic. That is a check made by `/collection` and `/pieces`, and its result is not part of `stateHash`. To compare two indexers on a collection, compare those responses as well as the digest. The root itself is in the genesis field 5, which the digest does not cover either.
- **Creation data.** The height and position of the block and transaction that created the P2MR Inscription (`createdHeight`, `createdIndex`) and the public key that opened the reveal leaf (`leafIssuer`) are not covered.
- **Derived views.** Authenticity, the reserve, the sale order, the price, and the closing P2MR Inscription are computed from P2MR Inscriptions and are not in the digest.
- **Undo data.** The rows kept to undo recent blocks are not covered.

The preimage and the digest are the same for every collection and for P2MR Inscriptions that belong to none. The recorded values for the public example are on the [example page](../examples/flatbits.md). A change to what the digest covers would change every recorded value, so the format is fixed. The store keeps the digest of every block it has applied in the `blocks` table (`height`, `hash`, `state_hash`). `/status` shows only the tip, so to compare an earlier height read that table, for example `SELECT state_hash FROM blocks WHERE height = 171486`.

## Performance

On the regtest chain that holds the 50-piece end-to-end collection and the full 10,000-piece launch
(1,143 blocks, 10,055 P2MR Inscriptions), one sync took 26.2 seconds. That is 43.6 blocks per second.
Resident memory moved from 82 MB to 201 MB.

## Sync

`follow` in `packages/indexer/follow.ts` reads `getblock` and catches up to the current tip.
It fetches a block as raw bytes (verbosity 0) and reads the outputs a block spends from the outputs it already stored.
It asks again at verbosity 3 only when a block spends an output it does not know. There is no
`getrawtransaction` call, so the indexer does not need `-txindex`. It does need undo data, which a pruned node may not
have. Do not prune blocks or witnesses. An output created earlier in the same block is read from that
block. The store keeps whether each output is P2MR. An input that spends an output known not to be
P2MR carries no P2MR Inscription (PINS-1 §4.2), and a P2MR spend without witness items stops the indexer
with `witness pruned` (PINS-2 §2). A database without that flag is upgraded in
place, and the outputs it already holds count as unknown: they are not checked. Rebuild the index
with `resync()` to check every input. Each block is applied synchronously, in the sync thread, so the API answers meanwhile. It follows regtest unless the caller names `testnet4` or `mainnet`, and the node's
`chain` must be `regtest`, `testnet4`, or `main`. `npm run indexer:serve` (the same process as
`npm run indexer:run`) is that caller for an operator. After the first catch-up it keeps polling
`getblockcount` and `getbestblockhash` (default every 15 seconds, `--poll` to change it). A new
height or a new tip hash calls `follow` again. Pass `--no-follow` to serve the API from the
catch-up snapshot and ignore later blocks. Output amounts are taken from transaction hex. A reorg
is a height whose stored hash is not the node's hash, or a fetched block whose parent is not the stored tip: the indexer disconnects to the fork and
applies the new blocks, including a reorg that arrives while it is polling. A node call that fails while polling is retried after 1 s, 2 s, 4 s and so on up to 60 s, and the process stops after 30 failures in a row. Undo rows are kept
for the last 1,000 blocks (configurable). A deeper reorg throws and names `store.resync()` followed
by `follow()` from the activation height.

The sale order stays `pending` until the block at genesis height + 6 is indexed and has 6 confirmations. The mix is `SHA256(sale_secret || internal block hash)`, the header hash in internal byte order, not the reversed display hex (PINS-5 §8.2). A reorg that replaces that block changes the order on the next read. The reserve is the PINS-5 §8 selection. `/collection` reports `reserveMode` (`configured` when the process was given a profile, `declared` when genesis field 5 or the collection document contains a `reserve` object, otherwise `none`) and `reserveVerified`. It does not list the groups. A genesis that carries no `sale_commitment` declares no sale: `orderStatus` is `none`, `seedRevealed` is false, and `priceStatus` is `none`, and no sale reveal or price P2MR Inscription is read for it. Otherwise `priceStatus` is `pending` until the first valid price P2MR Inscription by the genesis issuer, then `ready`, with `priceBits`, `priceSources`, `priceTime`, and `priceId`. The launch text is `pins-price/1`. A rehearsal indexer started with `--schema c/1` derives `p/1` and ignores the launch text. A later price P2MR Inscription is ignored. A genesis without those price keys is valid. `seedRevealed` is true once the issuer has inscribed the `pins-sale-reveal/1` record of PINS-5 §8.5 with the committed secret. `closingId` is the id of the `pins-close/1` closing P2MR Inscription of PINS-5 §7, once there is one. A P2MR Inscription after it is not an authentic item. If reserve selection throws, `/collection` still returns the collection: `reserveVerified` is false, `reserveReason` is the quota message, and `orderStatus` is `failed`. The sale field stays `waiting_for_wallet` until a wallet can complete `0x83`. A sale is still not open while `priceStatus` is `pending`.
