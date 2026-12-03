// SPDX-License-Identifier: Apache-2.0

/**
 * Labels, numbers and small blocks of the pages.
 */

import { brand } from "./brand.js";
import { h, request } from "./app-dom.js";

// Every page shows the global number, which counts every P2MR Inscription from 0.
// Collection item numbers appear only in the collection view and in the Collection facts of an item.
export const inscriptionLabel = (n) => `P2MR Inscription #${fmt(n)}`;
// The short form for a thumbnail caption: the same global number.
export const pinsLabel = (n) => `Pins #${fmt(n)}`;
// The item name is the singular the collection declares as its name prefix, without the number sign. Without one, the collection name.
export const itemBase = (prefix, name) => String(prefix || name || brand.pieceWord).replace(/[\s#]+$/, "");
export let collectionRecord = null;
export const itemName = () => itemBase(collectionRecord?.namePrefix, collectionRecord?.name);
export const itemLabel = (n) => `${itemName()} #${fmt(n)}`;
export const collectionTitle = (record) => (record?.name ? (/\bcollection$/i.test(record.name.trim()) ? record.name.trim() : `${record.name} Collection`) : brand.collectionNav);
export function setCollection(record) {
  if (!record || record.status !== "present") return;
  collectionRecord = record;
  const nav = document.getElementById("nav-collection");
  if (nav) nav.textContent = collectionTitle(record);
}
// The menu names the collection from its genesis record. Until that record is read, it keeps the generic word.
export async function loadCollection() {
  if (collectionRecord) return;
  try { setCollection((await request("/collection"))?.onchain); } catch { /* the menu keeps its generic word */ }
}
export const fmt = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString("en-US") : "unknown";
};
export const short = (s, n = 10) => (s && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s || "");
export const bytes = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "unknown";
  return v < 1024 ? `${v} B` : `${(v / 1024).toFixed(1)} kB`;
};
export const clip = (value, max) => {
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
export const link = (href, text, cls) => h("a", { href, class: cls }, text);
export const addrLink = (a) => (a ? link(`#/address/${encodeURIComponent(a)}`, a, "mono") : h("span", { class: "muted" }, "none (burned, lost, or unbound)"));
export const txLink = (t) => link(`#/tx/${t}`, t, "mono");
export const verified = (text = "Snapshot") => h("span", { class: "badge ok", title: "From the indexer snapshot. This explorer does not recompute ownership or the collection check." }, text);
export const manifestBadge = () => h("span", { class: "badge warn", title: "From the manifest file supplied with this explorer, not from the chain." }, "Manifest");

export function facts(rows) {
  const dl = h("dl", { class: "facts" });
  for (const [k, v] of rows.filter(Boolean)) if (v !== undefined && v !== null && v !== false) dl.append(h("dt", null, k), h("dd", null, v));
  return dl;
}

export function pager(total, offset, limit, go) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.floor(offset / limit) + 1;
  const input = h("input", { type: "number", min: 1, max: pages, value: page, "aria-label": "Page number" });
  return h("div", { class: "pager" },
    h("div", { class: "pager-group" },
      h("button", { disabled: page <= 1, onclick: () => go((page - 2) * limit) }, "Previous"),
      h("span", { class: "muted" }, `Page ${fmt(page)} of ${fmt(pages)}`)),
    h("div", { class: "pager-group" },
      input,
      h("button", { onclick: () => go((Math.min(pages, Math.max(1, Number(input.value) || 1)) - 1) * limit) }, "Go"),
      h("button", { disabled: page >= pages, onclick: () => go(page * limit) }, "Next")));
}
