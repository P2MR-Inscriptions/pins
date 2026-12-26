<!-- SPDX-License-Identifier: Apache-2.0 -->

# Changelog

The package version is 1.1.1, released with tools 1.3.0. The 1.2.0 tools release left it at 1.1.0, and tools 1.3.1, 1.4.0, 1.5.0 and 1.6.0 leave it at 1.1.1. The development mock indexer (`dev/mock-indexer.ts`) now reports the same standard versions as the reference indexer; the root [CHANGELOG.md](../CHANGELOG.md) records that wording.

## 1.1.1 - 2026-12-03

A bug fix and an internal change. No new feature, and nothing changes in what the pages show.

- `/api/block/<hash>` answers `404` for a block hash the node does not know (node RPC error -5), instead of `500`. Any other node error is still `500`.
- `public/app.js` is split into modules: `app-dom.js`, `app-labels.js`, `app-media.js`, `app-home.js`, `app-pages.js` and `app-status.js`. The code is moved as it is. A deployment that copies `public/` file by file must copy the new files too.
- The tests that read the page script read `app.js` and its modules (`test/app-source.ts`).

## 1.1.0 - 2026-12-02

- A piece of a `pins-collection/2` collection is shown by its own content type, like any P2MR Inscription.
- A failed indexer read is no longer reported as "not found". No answer, a timeout or an HTTP 5xx from the indexer is `503` with `Retry-After: 5`; an unexpected answer is `502`. Only the indexer's own `404` is `404`. Indexer reads without a deadline now give up after `CONTENT_TIMEOUT_MS`. A static file error other than a missing file is `500`, not `404`.
- A client on this machine is not rate-limited when it connects directly: the socket peer is loopback and no forwarding header is present. Forwarded requests stay limited. `RATE_LIMIT_LOOPBACK=1` turns the exemption off.
- `TRUST_PROXY=1` also works for a proxy that connects over `::1` or `::ffff:127.0.0.1`.

## 1.0.1 - 2026-11-16

- Default `RATE_PER_MINUTE` is 2000 and `MAX_CONCURRENCY` is 128, so a gallery page of 104 images does not hit a 429 or a 503. The limits still cap a client that keeps asking far faster.
- Image and text previews retry failed loads with backoff and honor `Retry-After`, then show "Preview unavailable".
- The home introduction says that the explorer shows P2MR Inscriptions that its indexer reads from a Qbit node, instead of naming "this computer".
- Every page except the collection view writes only the global number (counted from 0): `Pins #N` on the thumbnails of the home page and of the latest list (the large latest hero keeps `P2MR Inscription #N`), and `P2MR Inscription #N` in the title and facts of a P2MR Inscription page. The list is titled "Latest P2MR Inscriptions" and is newest first. A collection item's own number (for example `Flatbit #12`, from the name prefix of the genesis) appears only in the collection view and in the Collection facts of an item. The menu entry for the collection is named after it, for example "Flatbits Collection".
- SVG previews are no longer drawn with `image-rendering: pixelated`. Raster images keep it.
- `.env.example` and the README include a mainnet cookie login (`QBIT_RPC_URL` and `QBIT_RPC_DATADIR`).
- The search box takes the global P2MR Inscription number only: `7`, `#7`, `10,001`, `no. 7`, `inscription #7`, `Pins #7`, `P2MR Inscription #7`, in any case. Searching by a collection's own item number (`item 12`, `piece 12`, a bare `#12` as an item) is removed, so a search can no longer open an empty item page. The placeholder, the API error text, the README and the How it works guide say so. A number too large to be exact is "not recognized".
- The collection view says "item", not "piece", and a collection whose name already ends in "Collection" is not titled "Collection Collection".
- The How it works guide explains `Pins #N`, `P2MR Inscription #N` and the item number of a collection.

## 1.0.0

Read-only loopback explorer for PINS. It reads the indexer of this repository, takes an optional collection manifest (`config/examples/flatbits.json` is an example) and serves the page, `/api/*` and the content frame described in `README.md`. It logs in to the node with a cookie or with a user and password.
