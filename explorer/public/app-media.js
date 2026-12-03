// SPDX-License-Identifier: Apache-2.0

/**
 * Thumbnails and the viewer of inscribed content: images, text, gated media, full screen.
 */

import { mediaKind, normalizeType, PREVIEW_BYTES } from "./content-view.js";
import { attachImageRetry, fetchWithRetry } from "./content-retry.js";
import { h } from "./app-dom.js";
import { clip, inscriptionLabel, pinsLabel } from "./app-labels.js";
import { SAFE_ID, SHEET_COLS, status, view } from "./app.js";

function pxLength(raw, fallback) {
  const text = String(raw || "").trim();
  if (text.endsWith("rem")) return parseFloat(text) * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const value = parseFloat(text);
  return Number.isFinite(value) ? value : fallback;
}

function cardMetrics() {
  const style = getComputedStyle(document.documentElement);
  return {
    cell: pxLength(style.getPropertyValue("--cell"), 96),
    gap: pxLength(style.getPropertyValue("--gap"), 8),
  };
}

export function fitSheet(board) {
  const { cell, gap } = cardMetrics();
  const box = getComputedStyle(view);
  const max = Math.max(0, view.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight));
  const fit = Math.max(1, Math.floor((max + gap) / (cell + gap)));
  const cols = Math.min(SHEET_COLS, fit);
  board.style.width = `${cols * cell + Math.max(0, cols - 1) * gap}px`;
  board.style.setProperty("--cols", String(cols));
}

export function picture(src, alt, index, extra) {
  // The size hint comes from the manifest (status.artSize). Without one, the image has no hint and the style sizes it.
  const art = status?.artSize;
  return h("img", {
    class: extra || "px",
    src, alt,
    width: art?.width, height: art?.height,
    decoding: "async",
    loading: index < 10 ? "eager" : "lazy",
    fetchpriority: index < 4 ? "high" : "auto",
  });
}

const liveMedia = new Set();
export let fullReturn = null;

function stopOne(el) {
  if (!el) return;
  el.dataset.stopping = "1";
  liveMedia.delete(el);
  try {
    if (el.tagName === "IFRAME") el.src = "about:blank";
    else {
      el.pause?.();
      el.removeAttribute("src");
      el.load?.();
    }
  } catch { /* already gone */ }
}

export function releaseMedia() {
  for (const el of [...liveMedia]) stopOne(el);
  document.querySelectorAll(".viewer.is-enlarged").forEach((node) => clearEnlarge(node));
  document.querySelectorAll(".viewer-spacer").forEach((node) => node.remove());
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

function typeLabel(item) {
  if (item?.contentRole === "leaf-list") return "Leaf list";
  return clip(normalizeType(item?.contentType) || "No content type", 48);
}

function fallbackFrame(item, extra, message) {
  return h("div", { class: `tile${extra ? ` ${extra}` : ""}` },
    h("span", { class: "frame-note" }, typeLabel(item)),
    h("span", { class: "frame-note" }, message || "Preview unavailable"));
}

function imageFrame(item, index, extra) {
  if (item.bodyLength === 0) return fallbackFrame(item, extra, "No content bytes");
  const url = `/api/content/${item.id}`;
  const vector = mediaKind(item.contentType) === "svg";
  const img = picture(url, inscriptionLabel(item.number), index, `px${vector ? " vec" : ""}${extra ? ` ${extra}` : ""}`);
  attachImageRetry(img, url, () => {
    if (img.isConnected) img.replaceWith(fallbackFrame(item, extra, "Preview unavailable"));
  });
  return img;
}

function textFrame(item, extra) {
  const box = h("div", { class: `tile preview${extra ? ` ${extra}` : ""}` });
  const pre = h("pre", { class: "frame-text" }, item.bodyLength === 0 ? "No content bytes" : "Text");
  box.append(pre);
  if (item.bodyLength === 0 || !SAFE_ID.test(item.id)) return box;
  void fetchWithRetry(`/api/content/${item.id}?preview=1`).then(async (res) => {
    if (!box.isConnected) return;
    if (!res.ok) { pre.textContent = "Preview unavailable"; return; }
    const text = await res.text();
    if (!box.isConnected) return;
    pre.textContent = text.slice(0, PREVIEW_BYTES);
  }).catch(() => {
    if (box.isConnected) pre.textContent = "Preview unavailable";
  });
  return box;
}

function playIcon() {
  return h("svg", { viewBox: "0 0 24 24", width: "18", height: "18", "aria-hidden": "true", focusable: "false" },
    h("path", { d: "M8 5v14l11-7z", fill: "currentColor" }));
}
function stopIcon() {
  return h("svg", { viewBox: "0 0 24 24", width: "18", height: "18", "aria-hidden": "true", focusable: "false" },
    h("path", { d: "M6 6h12v12H6z", fill: "currentColor" }));
}
function fullIcon(exit) {
  const d = exit ? "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" : "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5";
  return h("svg", { viewBox: "0 0 24 24", width: "18", height: "18", "aria-hidden": "true", focusable: "false" },
    h("path", { d, fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" }));
}

function gatedFrame(item, kind, extra) {
  if (item.bodyLength === 0) return fallbackFrame(item, extra, "No content bytes");
  const box = h("div", { class: `tile media${extra ? ` ${extra}` : ""}` });
  const label = kind === "audio" ? "Play audio" : kind === "video" ? "Play video" : "Open page";
  const play = h("button", { type: "button", class: "frame-play", "aria-label": label, title: label }, playIcon());
  play.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    startMedia(box, item, kind);
  });
  box.append(play);
  return box;
}

function startMedia(box, item, kind) {
  const url = `/api/content/${item.id}`;
  const el = kind === "html"
    ? h("iframe", { sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: "Inscribed page", src: `${url}?frame=1` })
    : kind === "audio"
      ? h("audio", { controls: true, preload: "none", src: url })
      : h("video", { controls: true, preload: "none", playsinline: true, src: url });
  liveMedia.add(el);
  const fail = () => {
    if (el.dataset.stopping === "1" || !box.isConnected) return;
    stopOne(el);
    box.replaceWith(fallbackFrame(item, box.classList.contains("art") ? "art" : "", "Preview unavailable"));
  };
  el.addEventListener("error", fail);
  const stop = h("button", { type: "button", class: "frame-stop", "aria-label": "Stop", title: "Stop" }, stopIcon());
  stop.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    stopOne(el);
    if (box.isConnected) box.replaceWith(gatedFrame(item, kind, box.classList.contains("art") ? "art" : ""));
  });
  box.replaceChildren(el, stop);
  if (kind !== "html") {
    const started = el.play?.();
    if (started?.catch) started.catch(() => {});
  }
}

export function contentFrame(item, index, extra) {
  try {
    if (!item || !SAFE_ID.test(item.id || "")) return fallbackFrame(item, extra, "Preview unavailable");
    const kind = mediaKind(item.contentType);
    if (kind === "image" || kind === "svg") return imageFrame(item, index, extra);
    if (kind === "text") return textFrame(item, extra);
    if (kind === "audio" || kind === "video" || kind === "html") return gatedFrame(item, kind, extra);
    return fallbackFrame(item, extra, "Preview unavailable");
  } catch {
    return h("div", { class: `tile${extra ? ` ${extra}` : ""}` }, "Preview unavailable");
  }
}

export function cell(item, index) {
  try {
    const id = item && typeof item.id === "string" ? item.id : "";
    const label = pinsLabel(item?.number);
    const frame = contentFrame(item, index);
    if (!SAFE_ID.test(id)) return h("div", { class: "cell" }, frame, h("span", { class: "cap" }, label));
    return h("a", { class: "cell", href: `#/inscription/${id}`, title: id }, frame, h("span", { class: "cap" }, label));
  } catch {
    return h("div", { class: "cell" }, h("div", { class: "tile" }, "Preview unavailable"), h("span", { class: "cap" }, "P2MR Inscription"));
  }
}

export function syncFullButton(viewer) {
  const button = viewer.querySelector(".full-toggle");
  if (!button) return;
  const on = document.fullscreenElement === viewer || viewer.classList.contains("is-enlarged");
  const label = on ? "Exit full screen" : "Full screen";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  button.setAttribute("aria-pressed", on ? "true" : "false");
  button.replaceChildren(fullIcon(on));
}

export function clearEnlarge(viewer) {
  viewer.classList.remove("is-enlarged");
  const spacer = viewer.previousElementSibling;
  if (spacer?.classList?.contains("viewer-spacer")) spacer.remove();
  syncFullButton(viewer);
}

async function toggleFull(viewer, button) {
  const on = document.fullscreenElement === viewer || viewer.classList.contains("is-enlarged");
  if (on) {
    if (document.fullscreenElement === viewer) {
      try { await document.exitFullscreen(); } catch { /* already closed */ }
    }
    clearEnlarge(viewer);
    const back = fullReturn && fullReturn.isConnected ? fullReturn : button;
    back?.focus?.();
    return;
  }
  fullReturn = button;
  if (document.fullscreenEnabled && viewer.requestFullscreen) {
    try {
      await viewer.requestFullscreen();
      syncFullButton(viewer);
      return;
    } catch { /* denied or unavailable; use the in-page frame */ }
  }
  const spacer = h("div", { class: "viewer-spacer" });
  spacer.style.height = `${viewer.offsetHeight}px`;
  viewer.before(spacer);
  viewer.classList.add("is-enlarged");
  syncFullButton(viewer);
  button.focus();
}

export function detailViewer(item) {
  const viewer = h("div", { class: "viewer" });
  viewer.append(contentFrame(item, 0, "art"));
  const button = h("button", { type: "button", class: "full-toggle", "aria-label": "Full screen", title: "Full screen", "aria-pressed": "false" }, fullIcon(false));
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void toggleFull(viewer, button);
  });
  viewer.append(button);
  return viewer;
}
