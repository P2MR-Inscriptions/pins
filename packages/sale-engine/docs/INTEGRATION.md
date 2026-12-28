<!-- SPDX-License-Identifier: Apache-2.0 -->

# Integrating a sale site

The engine has no user interface. A site that sells with it needs a few server routes and a sale page; this page
says what each must do and which helpers to use. Every helper is pure TypeScript with no framework.

## Server side

- **Talk to the signer only through its socket.** `site/signer-client.ts` gives `signerClient(socketPath)`, a
  function for the five methods the signer answers: `status`, `feed` (`{ from }`), `template` (`{ q, R_r, R_b }`)
  and `commitment` (`{ txid }` or `{ template_id }`), and it also accepts the read-only `commitments` method
  (see [Signer commitments](#signer-commitments-read-only)). A `SignerRefusal` carries a code and a calm sentence for the
  buyer (`sold-out`, `busy`, `halted`, `stopped`, `q`, `script`, ...); show its message as it is. A
  `SignerUnavailable` means the signer could not be reached: say the sale is paused, never show the error.
- **Cache.** Read `status` at most every few seconds and keep the feed, asking only for entries after the last one
  you have; check that each read extends the one before (`../sale/feed.ts` `extendReport`).
- **Limit callers.** Use `site/rate-limit.ts` `CallerLimit` on every route that reaches the signer or the node.
  It keys callers with `site/client-key.ts` `clientKey`: an IPv4 address as itself (also when written as an
  IPv4-mapped IPv6 address) and an IPv6 address by its /64.
- **Pin the terms.** Ship `pinned-terms.json` (from `setup/pin-terms.ts`) with each release and refuse to open
  the sale unless `buyer/pinned-terms.ts` `pinnedTermsProblems` finds nothing. A network with no pinned terms is a
  closed sale.
- **Serve the feed** in pages of `{ schema, from, length, entries }` so `buyer/feed-client.ts` can read it.
- Keep a switch that closes the sale page without touching the signer, for maintenance.

### Public status

The signer's `status` answer is for the operator. It holds `items` (`total`, `free`, `held`, `delivered`,
`withdrawn`), `commitments`, `templates`, `halted` (the halt reason, which can name files of the store), `stopped`,
`scanned`, `unsoldAddress` and an `operator` block (tip, queue, signing rate, oldest purchase, last error text,
`remaining` and `soldOut`). Never send it to the browser as it is. Build the public status on the server from it:

| Public field | From the signer's status |
| --- | --- |
| `sold` | `items.delivered + items.held` |
| `salePieces` | `items.total` |
| `soldOut` | `items.free === 0` |
| `remaining` | `operator.remaining` when it is a whole number of 0 or more, else `null` |
| `open` | the open conditions below |
| `reason` | one fixed sentence of your own: "The sale is paused.", "The sale has ended.", "Sold out." or "The sale is not open right now." |

Publish only these (with the price, `q_max` and `cap` from the pinned terms). Never publish `halted`, the
`operator` block, the last error, `unsoldAddress` or any path; keep them for an admin page behind a login.
`saleProgress(status, supply)` takes exactly `{ sold, salePieces, soldOut, remaining }`; passing the signer's raw
status gives wrong counts.

### When the sale page is open

Open the sale (show the quantity picker and ask for templates) only when all of these hold, and read them again
before every template request:

1. Your maintenance switch is on.
2. The signer answered `status` just now (a `SignerUnavailable` closes the sale: "The sale is paused.").
3. `halted` is null ("The sale is paused." otherwise) and `stopped` is false ("The sale has ended.").
4. The signer's `unsoldAddress` is the one you expect.
5. The feed reads, validates, and extends the feed you read before.
6. `pinnedTermsProblems` finds nothing: the feed's terms are the pinned terms for this network.
7. Your indexer shows the collection, and the feed's `collection_root` and `price_bits` match its genesis and its
   first valid price record.
8. `items.free > 0` ("Sold out." otherwise).

When `operator.remaining` is 0 but items are still free, the sale is open but every item is reserved by open
purchases: show it as reserved, not sold out.

### Signer commitments (read-only)

The signer answers a fifth method, `commitments`, with schema `pins-sale-commitments/1`. It is for an operator
view of the sale: lists of commitments, of outcomes and of items. It is strictly read-only. It reads the signer's
memory only: it writes no file and no journal record, changes no state, does not wake the scan (unlike
`commitment`), and reads no key, signature or secret. Its answers hold no signed transaction, no input script, no
sent height, no journal text and no file path. `site/signer-client.ts` accepts `"commitments"` as a method; the
other methods are unchanged.

`params` is optional (no parameters means the first page of the `commitments` view). It must be a plain JSON
object, and every value must have the exact type: nothing is converted. Unknown keys, and an own `__proto__`,
`constructor` or `prototype` key, are refused with code `params`. A request line in which any object repeats a
key is refused with code `params` and id null.

| Parameter | Views | Meaning |
| --- | --- | --- |
| `view` | all | `"commitments"` (default), `"outcomes"` or `"items"`. |
| `limit` | all | Whole number from 1 to 200; default 50. |
| `pageToken` | all | The `nextPageToken` of the previous answer, a string of 1 to 256 characters. |
| `states` | all | Non-empty array of distinct states of the view: `waiting`, `assigned`, `delivered`, `refund-now`, `refunded`, `dead` for `commitments`; `delivered`, `refunded`, `dead` for `outcomes`; `in-sale`, `delivered`, `withdrawn` for `items`. |
| `sinceHeight`, `untilHeight` | `commitments` | Whole numbers from 0 to 2,147,483,647, on the confirmation height `hC`; `sinceHeight` must not be above `untilHeight`. |
| `txid` or `templateId` | `commitments` | 64 lowercase hex characters; not both. |
| `numbers` | `items` | Array of 1 to 50 distinct whole item numbers. |

A `pageToken` that is malformed, or that was made for another view or other filters, is refused with code
`page-token`. The token is unsigned base64url text that names a position in data the caller may already read. It
holds no file offset and is never derived from a secret, so treat it as opaque and send it back unchanged.

Every answer is `{ schema, view, network, version, scanned, total, nextPageToken, rows }`, plus `byState` for
the `commitments` view and `counts` for the `items` view. `version` counts the journal records applied, so it
changes when the sale changes. `scanned` is `{ height, hash }` or null. `total` is the number of rows that match
the filters. `nextPageToken` is null on the last page. An answer is at most 256 KiB of JSON: when a page would be
larger, rows are dropped from its end and `nextPageToken` continues after the last row kept, so ask for the next
page as usual.

- **`commitments`**: newest first by `(hC, index, txid)`. This is a live view: a commitment that changes state
  between two pages can move. Each row is `{ txid, templateId, state, reasonCode, q, count, hC, index,
  receiveScript, items, deliveryTxid, refundTxid, outcomeHeight, sent, deliveryDeadline, refundLaterFrom }`.
  `items` holds the item numbers only once the commitment is delivered, and is empty otherwise. `deliveryTxid`
  is set only when delivered, `refundTxid` only when refunded or dead. `sent` is true or false. `reasonCode` is
  null or one of `stopped`, `template-used`, `late-confirm`, `too-late`, `cap`, `sold-out`, `no-delivery`,
  `other`. `byState` counts every commitment by state, without the filters.
- **`outcomes`**: every delivered, refunded or dead commitment, oldest outcome first, by an append-only `seq`
  given when the outcome is applied. New outcomes always land after the page token, so a sum over pages never
  misses or counts an outcome twice. Each row is `{ seq, txid, outcome, q, count, outcomeTxid, outcomeHeight }`,
  with `outcome` one of `delivered`, `refunded`, `dead`.
- **`items`**: by item number ascending. Each row is `{ n, status, deliveryTxid, outcomeHeight }`, with
  `status` one of `in-sale`, `delivered`, `withdrawn`. An item still in the sale is `in-sale` whether it is
  free or held: no answer tells a held item from a free one by its number. `counts` is
  `{ total, free, held, delivered, withdrawn }` over all items, as in `status`.

Like `status`, these answers are for the operator. Do not send them to the browser as they are.

## Sale page

1. Show the price and progress from the public status above: `buyer/progress.ts` `saleProgress(status, supply)` gives
   `sold`, `left`, `percent`, `soldOut`, `reserved` and `almostSoldOut`; `maxQuantity(q_max, cap, left)` bounds
   the quantity picker. Say "sold out" only when `soldOut` is true; when `reserved` is true, every remaining item is
   held by purchases that are still open, and some may come back.
2. Ask the signer for a template with the buyer's receive and return scripts. Before the buyer pays, run every
   buyer check of `../sale/committed-buyer.ts` with the pinned terms as the expected values. Pay only if all pass.
3. Remember the purchase in the browser (`buyer/orders.ts`: the commitment txid and the template id) and give the
   buyer a link to its status (`orderLink`).

## Purchase status

`buyer/order-state.ts` `orderState(answer, tip)` turns the signer's `commitment` answer into one state. Suggested
wording, calm on purpose (every state ends in the buyer's items or their money back):

| State | Title | Text |
| --- | --- | --- |
| `unseen` | Buying… | Your payment is not in a block yet. This usually takes a few minutes. This page checks again by itself. |
| `waiting` | Buying… | Your payment is in block *h_c*. Delivery starts after a couple more blocks. |
| `queued` | Buying… | Your items are on their way, usually within *etaText(etaSeconds)*. Purchases are delivered in the order they were paid. |
| `sending` | Buying… | Your delivery has been sent. Your items arrive when it confirms, usually within a few minutes. |
| `delivered` | You bought *n* items | Your items are in your wallet: *#numbers*. |
| `refunding` | Refund on its way | The reason's line (below), then: The refund is being sent now. You do not need to do anything. |
| `refunded` | Refunded | The reason's line, then: Your money is back in your wallet. Nothing else is needed from you. |
| `refund-later` | Refund available | Since block *refundLaterFrom*, a refund that needs no signature is valid. The sale sends it by itself. You can also send it yourself. |

While a purchase is open, add: "If anything holds this purchase up, your money comes back anyway: from block
*refundLaterFrom* a refund that needs no signature is valid, and the sale sends it by itself."

Reason lines (`state.reason.kind`), each followed by "so none was delivered and your payment is returned in full,
less the small refund fee":

| Reason | Line |
| --- | --- |
| `sold-out` | Every item was taken before your purchase could be filled, |
| `cap` | This purchase would pass the limit of *cap* items per buyer, |
| `stopped` | The sale was stopped before your purchase was filled, |
| `expired` | Your payment confirmed after the request had expired, |
| `late` | This purchase could not be delivered in time (no "none was delivered": a delivery may still confirm first) |
| `second-payment` | This request was already paid once, so this second payment is returned |

`step` (1 to 4) drives a four-step indicator: paid, confirmed, delivering, delivered. `tx` names the transaction to
link: the delivery, the refund, or the buyer's own payment.

When `selfRefund` is true, offer the two refund transactions from `buyer/self-refund.ts`
`selfRefund(feed, templateId, txid)`: they need no signature and pay only the buyer's own scripts, so the buyer can
broadcast them with any Qbit node.
