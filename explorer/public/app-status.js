// SPDX-License-Identifier: Apache-2.0

/**
 * The status bar: the indexer and the node.
 */

import { indexedStatus, nodeStatus } from "./status-tone.js";
import { h } from "./app-dom.js";
import { fmt } from "./app-labels.js";
import { countedInscriptions } from "./app.js";

function tagIcon(kind) {
  const path = kind === "ok" ? "M5 12.5 9.2 17 19 7" : kind === "bad" ? "M7 7l10 10M17 7 7 17" : kind === "warn" ? "M12 7v6M12 17h.01" : "";
  if (!path) return null;
  return h("svg", { class: "tag-icon", viewBox: "0 0 24 24", width: "12", height: "12", "aria-hidden": "true", focusable: "false" },
    h("path", { d: path, fill: "none", stroke: "currentColor", "stroke-width": "2.4", "stroke-linecap": "round" }));
}

function statusTag(kind, label, value, title) {
  return h("span", { class: kind === "neutral" ? "tag" : `tag ${kind}`, title: title || "" },
    h("span", { class: "tag-k" }, label),
    h("span", { class: "tag-v" }, tagIcon(kind), value));
}

export function stateControl(hash) {
  const line = document.getElementById("state-line");
  if (!line) return;
  line.replaceChildren(
    h("span", { class: "tag-k" }, "State"),
    h("span", { class: "mono state-full" }, hash || "none"));
}

export function paintStatus(foot, body) {
  const ix = body?.indexer;
  if (!ix?.reachable) {
    stateControl("");
    foot.replaceChildren(statusTag("bad", "Indexer", ix?.error || "unreachable", "The explorer could not read the indexer. It does not answer until the first catch-up finishes."));
    return;
  }
  const snap = body.snapshot || {};
  const indexed = indexedStatus({
    ready: snap.ready, preview: snap.preview, stale: snap.stale, loading: snap.loading,
    indexedHeight: snap.height, nodeHeight: ix.height,
  });
  const node = nodeStatus({ enabled: body.rpc?.enabled, reachable: body.rpc?.reachable });
  const count = snap.preview || snap.ready ? fmt(snap.inscriptions) : "unknown";
  const hash = ix.stateHash || "";
  const nodeTitle = node.text === "connected"
    ? "RPC answered. That does not mean the index matches the tip, and it is not a collection check."
    : "RPC connection only. This is not a collection check.";
  const tags = [
    statusTag("neutral", "Network", ix.network || "unknown", "Chain name reported by the indexer."),
    statusTag(indexed.kind, "Indexed", indexed.text, "Snapshot height. Current means it matches the indexer tip. It is not a collection check."),
    statusTag("neutral", "Count", count, snap.preview || snap.ready ? `${countedInscriptions(snap.inscriptions)} in the snapshot. Not an authenticity total.` : "P2MR Inscriptions in the snapshot. Not an authenticity total."),
    statusTag(node.kind, "Node", node.text === "connected" && Number.isInteger(ix.height) && Number.isInteger(snap.height) && ix.height !== snap.height ? `connected · tip ${fmt(ix.height)}` : node.text, nodeTitle),
  ];
  stateControl(hash);
  foot.replaceChildren(...tags);
}
