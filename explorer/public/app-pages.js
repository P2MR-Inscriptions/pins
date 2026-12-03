// SPDX-License-Identifier: Apache-2.0

/**
 * The pages of the explorer: lists, the collection, a P2MR Inscription, an address, a transaction, a block.
 */

import { brand } from "./brand.js";
import { attachImageRetry } from "./content-retry.js";
import { backHash } from "./history.js";
import { h, openPage } from "./app-dom.js";
import { headerOffset, syncHeaderOffset } from "./app-home.js";
import { addrLink, bytes, clip, collectionTitle, facts, fmt, inscriptionLabel, itemBase, itemLabel, itemName, link, loadCollection, manifestBadge, pager, setCollection, short, txLink, verified } from "./app-labels.js";
import { cell, contentFrame, detailViewer, fitSheet, picture } from "./app-media.js";
import { PAGE_SIZE, countedInscriptions, go, lastListHash, query, slicePage, status } from "./app.js";

export let guideAnchor = null;

export function scrollGuideHeading(heading) {
  guideAnchor = heading || null;
  if (!heading?.isConnected) return;
  syncHeaderOffset();
  heading.focus({ preventScroll: true });
  const top = heading.getBoundingClientRect().top + window.scrollY - headerOffset();
  window.scrollTo(0, Math.max(0, Math.round(top)));
}

export async function inscriptionsPage(q) {
  const page = openPage();
  const offset = Number(query(q).offset) || 0;
  const data = await page.get(`/inscriptions?offset=${offset}&limit=${PAGE_SIZE}`);
  if (!page.live()) return;
  const to = (o) => go(`/inscriptions?offset=${o}`);
  page.show(h("h1", null, "Latest P2MR Inscriptions"), h("p", { class: "lede" }, `${countedInscriptions(data.total)}, newest first.`),
    h("div", { class: "grid" }, data.inscriptions.map(cell)), pager(data.total, offset, PAGE_SIZE, to));
}

export async function collectionPage(q) {
  const page = openPage();
  const params = query(q);
  const offset = Number(params.offset) || 0, only = params.verified === "1";
  const col = await page.get("/collection");
  if (!page.live()) return;
  const list = col.piecesComplete
    ? await page.get(`/collection/pieces?offset=${offset}&limit=${PAGE_SIZE}${only ? "&authentic=1" : ""}`)
    : { pieces: [], total: 0 };
  if (!page.live()) return;
  if (col.onchain.status === "pending") {
    page.show(h("h1", { class: "collection-title" }, brand.collectionNav), h("p", { class: "lede" }, "The collection record is still loading. Item totals are not shown yet."));
    return;
  }
  if (col.onchain.status !== "present") {
    page.show(h("h1", null, "Collection"), h("div", { class: "err" }, h("strong", null, "No collection in this snapshot yet"),
      h("p", null, "The indexer has not recorded a valid collection genesis. If it is still syncing, wait until it reaches the tip, then reload this page.")));
    return;
  }
  const c = col.onchain;
  setCollection(c);
  const to = (o, v = only) => go(`/collection?offset=${o}${v ? "&verified=1" : ""}`);
  const jump = h("input", { type: "number", min: c.first, max: c.first + c.supply - 1, placeholder: `${itemName()} #${c.first}–${c.first + c.supply - 1}`, "aria-label": "Item number" });
  const mismatch = col.checks.some((k) => k.match === false);
  const summary = col.piecesComplete
    ? `${fmt(col.authenticPieces)} of ${fmt(c.supply)} items are authentic in this indexer snapshot.`
    : "Item totals stay hidden until the collection check finishes.";
  const genesis = h("div", { class: "section genesis" }, h("h3", null, "Collection genesis ", verified()),
    facts([["Genesis P2MR Inscription", link(`#/inscription/${c.genesisId}`, c.genesisId, "mono")], ["Merkle root", h("span", { class: "mono" }, c.root)], ["Issuer key", h("span", { class: "mono" }, c.issuer)], ["Item type", c.schema === "pins-collection/2" ? "one per item" : c.itemType]]));
  page.show(
    h("h1", { class: "collection-title" }, collectionTitle(c)),
    h("p", { class: "lede" }, summary),
    genesis,
    h("details", { class: "manifest", open: mismatch },
      h("summary", null, `Manifest check: ${col.checks.filter((k) => k.match === true).length} of ${col.checks.length} fields match the chain `, mismatch ? h("span", { class: "badge bad" }, "differs from chain") : manifestBadge()),
      h("p", { class: "muted" }, "The manifest is a config file supplied with this explorer, not chain data. It is shown beside the indexed values so the two stay distinct."),
      table(["Field", "Manifest", "On-chain", ""], col.checks.map((k) => [k.field, h("span", { class: "mono" }, String(k.manifest)), h("span", { class: "mono" }, k.onchain === null ? "not found" : String(k.onchain)),
        k.match === true ? h("span", { class: "badge ok" }, "match") : k.match === false ? h("span", { class: "badge bad" }, "differs") : h("span", { class: "badge warn" }, "unknown")]))),
    col.piecesComplete ? h("div", { class: "bar" },
      h("form", { class: "bar", onsubmit: (e) => { e.preventDefault(); if (jump.value) go(`/${brand.piecePath}/${Number(jump.value)}`); } }, jump, h("button", { type: "submit" }, "Open item")),
      h("label", { class: "bar" }, h("input", { type: "checkbox", checked: only, onchange: (e) => to(0, e.target.checked) }), "Authentic items only")) : h("p", { class: "muted" }, "The item list is still loading."),
    col.piecesComplete ? (() => {
      const sheet = h("div", { class: "sheet" },
        h("div", { class: "grid" }, list.pieces.map((p, index) => {
          if (!p.inscriptionId) return h("a", { class: "cell", href: `#/${brand.piecePath}/${p.number}` }, h("div", { class: "tile empty" }, "not inscribed"), h("span", { class: "cap" }, itemLabel(p.number)));
          // A pins-collection/2 piece has its own content type (PINS-5 §3.1): show it as any other P2MR Inscription.
          if (typeof p.contentType === "string") return h("a", { class: "cell", href: `#/inscription/${p.inscriptionId}`, title: p.inscriptionId }, contentFrame({ id: p.inscriptionId, contentType: p.contentType }, index), h("span", { class: "cap" }, itemLabel(p.number)));
          const url = `/api/content/${p.inscriptionId}`;
          const img = picture(url, `${c.name} ${p.number}`, index);
          attachImageRetry(img, url, () => { if (img.isConnected) img.replaceWith(h("div", { class: "tile" }, "Preview unavailable")); });
          return h("a", { class: "cell", href: `#/inscription/${p.inscriptionId}`, title: p.inscriptionId }, img, h("span", { class: "cap" }, itemLabel(p.number)));
        })),
        pager(list.total, offset, PAGE_SIZE, to));
      fitSheet(sheet);
      return sheet;
    })() : null);
}

function table(head, rows) {
  return h("div", { class: "table-scroll" }, h("table", null, h("thead", null, h("tr", null, head.map((x) => h("th", null, x)))), h("tbody", null, rows.map((r) => h("tr", null, r.map((c) => h("td", null, c)))))));
}

export async function piecePage(n) {
  const page = openPage();
  const piece = await page.get(`/collection/pieces/${n}`);
  if (!page.live()) return;
  if (piece.inscriptionId) { location.replace(`#/inscription/${piece.inscriptionId}`); return; }
  await loadCollection();
  if (!page.live()) return;
  page.show(h("h1", null, itemLabel(n)), h("div", { class: "err" }, h("strong", null, "No authentic P2MR Inscription for this number"),
    h("p", null, "Nothing in this snapshot passes the collection check for this item. It may not be inscribed yet.")), h("p", null, link("#/collection", "Back to the collection")));
}

export async function numberPage(n) {
  const page = openPage();
  const item = await page.get(`/number/${n}`);
  if (!page.live()) return;
  location.replace(`#/inscription/${item.id}`);
}

function locationText(loc) {
  if (!loc || typeof loc !== "object") return "unknown";
  if (loc.state !== "located") return typeof loc.state === "string" ? loc.state : "unknown";
  if (typeof loc.txid !== "string") return "unknown";
  return [link(`#/tx/${loc.txid}`, `${loc.txid}:${loc.vout}`, "mono"), h("span", { class: "muted" }, ` bit offset ${loc.offset}`)];
}

export async function inscriptionPage(id) {
  const page = openPage();
  const i = await page.get(`/inscription/${id}`);
  if (!page.live()) return;
  const viewer = detailViewer(i);
  const showBadge = i.authenticity === "confirmed" && i.snapshotStale !== true;
  const onChain = i.chain === "confirmed" && i.snapshotStale !== true;
  const finalNote = i.piece && i.piece.final === false && Number.isInteger(i.piece.confirmations)
    ? ` Collection record has ${fmt(i.piece.confirmations)} confirmations and is not marked final.`
    : "";
  const chainTitle = `Indexer snapshot includes this P2MR Inscription in block ${fmt(i.createdHeight)}. Not a finality claim.${finalNote}`;
  const chainBadge = onChain
    ? h("p", { class: "chain-badge" }, h("a", { href: `#/block/${i.createdHeight}`, title: chainTitle }, "On-chain"))
    : null;
  const chainNote = onChain ? null
    : i.chain === "stale" || i.snapshotStale
      ? h("p", { class: "auth-note" }, "On-chain is hidden. This snapshot may not match the indexer tip.")
      : i.chain === "mock"
        ? h("p", { class: "auth-note" }, "Mock data. On-chain is not confirmed.")
        : h("p", { class: "auth-note" }, "On-chain is not confirmed.");
  const authNote = i.snapshotStale
    ? h("p", { class: "auth-note" }, "Authentic is hidden. A newer indexer read was not applied.")
      : i.authenticity === "confirmed"
      ? h("p", { class: "auth-badge" }, h("strong", { title: "Indexer collection check for this P2MR Inscription, current snapshot." }, "Authentic"))
      : i.authenticity === "rejected"
        ? h("p", { class: "auth-note" }, "Collection check: not authentic.")
        : h("p", { class: "auth-note" }, "Collection check: not confirmed.");
  const lede = i.snapshotStale
    ? "A P2MR Inscription (PINS). The snapshot is stale."
    : showBadge
      ? (i.piece?.final ? "Authentic in this snapshot, and the indexer marks it final." : "Authentic in this snapshot. The indexer does not mark it final yet.")
      : i.authenticity === "rejected"
        ? `Not authentic${i.piece?.reason ? `: ${i.piece.reason}` : "."}`
        : "A P2MR Inscription (PINS).";
  const backTo = backHash(lastListHash, location.hash || "#/");
  const backArrow = h("svg", { class: "back-arrow", viewBox: "0 0 24 24", width: "20", height: "20", "aria-hidden": "true", focusable: "false" },
    h("path", { d: "M15 5 8 12l7 7", fill: "none", stroke: "currentColor", "stroke-width": "2.6", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  const hopArrow = (direction) => h("svg", { viewBox: "0 0 24 24", width: "22", height: "22", "aria-hidden": "true", focusable: "false" },
    h("path", { d: direction === "prev" ? "M15 5 8 12l7 7" : "M9 5l7 7-7 7", fill: "none", stroke: "currentColor", "stroke-width": "2.6", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  const hop = (target, label, direction) => target?.id
    ? h("a", { class: "insc-hop", href: `#/inscription/${target.id}`, "aria-label": label }, hopArrow(direction))
    : h("button", { type: "button", class: "insc-hop", disabled: true, "aria-label": label }, hopArrow(direction));
  const attrs = Array.isArray(i.piece?.attributes) && i.piece.attributes.length ? i.piece.attributes : i.metadata?.decoded?.meta?.attributes;
  const traitRows = Array.isArray(attrs) ? attrs.filter((row) => row && typeof row === "object").slice(0, 40).map((row) => [clip(row.trait_type, 80), clip(row.value, 80)]) : [];
  let decodedText = "";
  if (i.metadata?.decoded !== undefined) {
    try { decodedText = JSON.stringify(i.metadata.decoded, null, 2); } catch { decodedText = ""; }
    if (decodedText.length > 8000) decodedText = `${decodedText.slice(0, 8000)}\n…`;
  }
  const rawHex = typeof i.metadata?.rawHex === "string" ? i.metadata.rawHex.slice(0, 8000) : "";
  const fields = Array.isArray(i.fields) ? i.fields : [];
  const flags = Array.isArray(i.flags) ? i.flags.filter((flag) => typeof flag === "string") : [];
  const tx = typeof i.txid === "string" && /^[0-9a-f]{64}$/.test(i.txid) ? txLink(i.txid) : "none";
  const heading = inscriptionLabel(i.number);
  const ext = status?.externalExplorer;
  page.show(
    h("div", { class: "detail" },
      h("div", { class: "detail-actions" },
        h("a", { class: "back", id: "detail-back", href: backTo }, backArrow, "Back"),
        h("div", { class: "insc-nav" },
          hop(i.neighbors?.prev, "Previous P2MR Inscription", "prev"),
          hop(i.neighbors?.next, "Next P2MR Inscription", "next"))),
      h("div", { class: "art-wrap" }, viewer, h("div", { class: "badge-row" }, chainBadge, showBadge ? authNote : null)),
      h("div", { class: "detail-copy" },
      h("h1", null, heading),
      h("p", { class: "lede" }, lede),
      chainNote,
      showBadge ? null : authNote,
      h("div", { class: "legend" }, verified(), "Names and attributes below are field 5 from the indexer snapshot."))),
    h("div", { class: "section" }, h("h3", null, "P2MR Inscription ", verified()),
      facts([
        ["P2MR Inscription ID", h("span", { class: "mono" }, i.id)], ["Global number", [inscriptionLabel(i.number), h("span", { class: "muted" }, " (global, starts at 0)")]],
        ["Transaction", tx], ["Content type", clip(typeof i.contentType === "string" && i.contentType ? i.contentType : "none", 80)], ["Size", bytes(i.bodyLength)],
        ["Content SHA-256", h("span", { class: "mono" }, i.bodySha256)],
        ["Created in block", link(`#/block/${i.createdHeight}`, fmt(i.createdHeight))],
        ["Current owner", addrLink(i.ownerAddress)], ["Location", locationText(i.location)],
        ["Last moved in block", link(`#/block/${i.locationHeight}`, fmt(i.locationHeight))],
        ["Flags", flags.length ? clip(flags.join(", "), 200) : "none"], ["Reveal key", h("span", { class: "mono" }, clip(i.leafIssuer || "none", 80))],
        ["Raw content", [link(`/api/content/${i.id}`, "view"), " · ", link(`/api/content/${i.id}?download=1`, "download bytes")]],
        ext ? ["Node explorer", link(`${ext}/tx/${i.txid}`, "open transaction")] : null])),
    i.piece ? h("div", { class: "section" }, h("h3", null, "Collection ", verified()),
      facts([["Collection", link("#/collection", i.piece.collectionName ?? "collection")], ["Item", link("#/collection", `${itemBase(i.piece.namePrefix, i.piece.collectionName)} #${fmt(i.piece.number)}`)],
        ["Confirmations", `${fmt(i.piece.confirmations)}${i.piece.final ? " (final)" : " (not final yet)"}`],
        ["Genesis", link(`#/inscription/${i.piece.genesisId}`, short(i.piece.genesisId, 12), "mono")]])) : null,
    h("div", { class: "section" }, h("h3", null, "Metadata ", verified("Field 5")),
      i.metadata ? [
        i.metadata.error ? h("div", { class: "err" }, "Field 5 could not be decoded.") : null,
        i.metadata.truncated ? h("p", { class: "muted" }, "Field 5 is longer than this page shows.") : null,
        traitRows.length ? table(["Trait", "Value"], traitRows) : null,
        h("details", null, h("summary", null, "Decoded CBOR and raw bytes"),
          decodedText ? h("pre", null, decodedText) : null,
          rawHex ? h("pre", null, rawHex) : null)
      ] : h("p", { class: "muted" }, "This P2MR Inscription carries no metadata field."),
      h("details", null, h("summary", null, "All envelope fields"), table(["Tag", "Value (hex)"], fields.slice(0, 80).map((f) => [String(f?.tag ?? ""), h("span", { class: "mono" }, short(typeof f?.value === "string" ? f.value : "", 40))])))));
  document.getElementById("detail-back")?.focus({ preventScroll: true });
}

export async function addressPage(addr, q) {
  const page = openPage();
  const offset = Number(query(q).offset) || 0;
  const a = await page.get(`/address/${encodeURIComponent(addr)}?offset=${offset}&limit=${PAGE_SIZE}`);
  if (!page.live()) return;
  const to = (o) => go(`/address/${addr}?offset=${o}`);
  page.show(
    h("h1", null, "Address"), h("p", { class: "mono" }, a.address),
    h("div", { class: "legend" }, verified(), "Each P2MR Inscription is bound to one bit. The indexer follows that bit first-in-first-out (PINS-3). This page shows the stored snapshot and does not recompute it."),
    facts([["PINS held", fmt(a.total)], ["From the collection", fmt(a.collectionPieces)], ["Outputs holding PINS", fmt(a.outputs.length)]]),
    a.total === 0 ? h("p", { class: "muted" }, "This address holds no PINS in the current index.") : h("div", { class: "grid" }, a.inscriptions.map(cell)),
    a.total > PAGE_SIZE ? pager(a.total, offset, PAGE_SIZE, to) : null,
    a.outputs.length ? h("div", { class: "section" }, h("h3", null, "Outputs ", verified()),
      table(["Output (txid:vout)", "PINS"], a.outputs.slice(0, PAGE_SIZE).map((o) => [link(`#/tx/${o.outpoint.split(":")[0]}`, o.outpoint, "mono"), String(o.count)])),
      a.outputs.length > PAGE_SIZE ? h("p", { class: "muted" }, `Showing ${PAGE_SIZE} of ${fmt(a.outputs.length)} outputs.`) : null) : null);
}

export async function txPage(txid, q) {
  const page = openPage();
  const t = await page.get(`/tx/${txid}`);
  if (!page.live()) return;
  const offset = Number(query(q).offset) || 0;
  const created = slicePage(t.created, offset);
  const holding = slicePage(t.holding, 0);
  const list = (part) => part.shown.length ? h("div", { class: "grid" }, part.shown.map(cell)) : h("p", { class: "muted" }, "None.");
  const ext = status?.externalExplorer;
  const to = (o) => go(`/tx/${txid}?offset=${o}`);
  page.show(h("h1", null, "Transaction"), h("p", { class: "mono" }, txid),
    ext ? h("p", null, link(`${ext}/tx/${txid}`, "Open in the node explorer")) : null,
    t.node ? h("div", { class: "section" }, h("h3", null, "From your node ", verified("Node RPC")),
      facts([["Confirmations", t.node.confirmations !== undefined ? fmt(t.node.confirmations) : null], ["Block", t.node.blockhash ? h("span", { class: "mono" }, t.node.blockhash) : null],
        ["Size", t.node.size !== undefined ? `${fmt(t.node.size)} B` : null], ["Outputs", t.node.vout ? String(t.node.vout.length) : null]])) :
      t.nodeError ? h("p", { class: "muted" }, `Node details unavailable: ${t.nodeError}`) : null,
    h("div", { class: "section" }, h("h3", null, "P2MR Inscriptions created here ", verified()), list(created), created.total > PAGE_SIZE ? pager(created.total, created.offset, PAGE_SIZE, to) : null),
    h("div", { class: "section" }, h("h3", null, "P2MR Inscriptions currently in this transaction's outputs ", verified()), list(holding),
      holding.total > PAGE_SIZE ? h("p", { class: "muted" }, `Showing ${PAGE_SIZE} of ${fmt(holding.total)} held here.`) : null),
    h("p", { class: "muted" }, "The indexer lists transactions that created PINS or that currently hold PINS."));
}

export async function blockPage(param, q) {
  const page = openPage();
  const b = await page.get(`/block/${param}`);
  if (!page.live()) return;
  const offset = Number(query(q).offset) || 0;
  const created = slicePage(b.created, offset);
  const to = (o) => go(`/block/${param}?offset=${o}`);
  page.show(h("h1", null, `Block ${fmt(b.height)}`), b.hash ? h("p", { class: "mono" }, b.hash) : null,
    b.header ? facts([["Confirmations", b.header.confirmations !== undefined ? fmt(b.header.confirmations) : null], ["Transactions", b.header.nTx !== undefined ? fmt(b.header.nTx) : null],
      ["Time", b.header.time ? new Date(b.header.time * 1000).toLocaleString() : null],
      ["Previous", b.height > 0 ? link(`#/block/${b.height - 1}`, fmt(b.height - 1)) : null], ["Next", b.header.nextblockhash ? link(`#/block/${b.height + 1}`, fmt(b.height + 1)) : null]]) :
      h("p", { class: "muted" }, b.nodeError ? `Block details unavailable: ${b.nodeError}` : "Block details need node RPC. See .env.example. The P2MR Inscriptions below come from the indexer."),
    h("div", { class: "section" }, h("h3", null, "P2MR Inscriptions created in this block ", verified()),
      created.shown.length ? h("div", { class: "grid" }, created.shown.map(cell)) : h("p", { class: "muted" }, "None."),
      created.total > PAGE_SIZE ? pager(created.total, created.offset, PAGE_SIZE, to) : null));
}

/* ---------- router, search, status ---------- */
