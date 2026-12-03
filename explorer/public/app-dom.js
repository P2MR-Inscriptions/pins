// SPDX-License-Identifier: Apache-2.0

/**
 * Building the page: elements, API reads, and the reads of one page.
 */

import { pageSignal, render, routeSerial } from "./app.js";

// document.createElement("svg") is an HTML element and does not paint.
// Arrows and status marks have to be created in the SVG namespace.
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(["svg", "path", "circle", "g", "line", "polyline", "polygon", "rect"]);
export const h = (tag, attrs, ...kids) => {
  const svg = SVG_TAGS.has(tag);
  const el = svg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class" && !svg) el.className = v;
    else if (k.startsWith("on") && !svg) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
};

export async function request(path, signal) {
  const res = await fetch(`/api${path}`, signal ? { signal } : {});
  let body = null;
  try { body = await res.json(); } catch { /* handled below */ }
  if (!res.ok) throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status });
  return body;
}

export function openPage() {
  const serial = routeSerial;
  const signal = pageSignal;
  return {
    live: () => serial === routeSerial && !signal.aborted,
    show: (...nodes) => { if (serial === routeSerial) render(...nodes); },
    get: (path) => request(path, signal),
  };
}
