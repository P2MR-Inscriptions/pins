// SPDX-License-Identifier: Apache-2.0

// PINS explorer front end. Plain ES module, no dependencies and no remote scripts.
// API text is untrusted: it is inserted only with textContent / createTextNode.
import { brand } from "./brand.js";
import { guideSections } from "./guide.js";
import { qbitLinks, qbitSections } from "./qbit-page.js";
import { backHash, isDetailHash, isTransientHash } from "./history.js";
import { h, request } from "./app-dom.js";
import { concealPinsGithub, fitHomeGaps, home, placePinsGithub, reserveFooter, syncHeaderOffset } from "./app-home.js";
import { fmt, inscriptionLabel, loadCollection } from "./app-labels.js";
import { clearEnlarge, contentFrame, fullReturn, releaseMedia, syncFullButton } from "./app-media.js";
import { addressPage, blockPage, collectionPage, guideAnchor, inscriptionPage, inscriptionsPage, numberPage, piecePage, scrollGuideHeading, txPage } from "./app-pages.js";
import { paintStatus, stateControl } from "./app-status.js";

export const view = document.getElementById("view");
export const SAFE_ID = /^[0-9a-f]{64}i\d+$/;
export const PAGE_SIZE = 104;
export const HOME_SIDE = 14;
export const HOME_FETCH = HOME_SIDE + 1;
export const SHEET_COLS = 13;
const listScroll = new Map();
export let lastListHash = null;
let hereHash = "";
let restoreScroll = null;
export let status = null;
export let routeSerial = 0;
export let pageSignal = null;
let pageAbort = new AbortController();
let retryTimer = 0;
let statusTask = null;

const errorBox = (e) => h("div", { class: "err", role: "alert" },
  h("strong", null, e.status === 404 ? "Not found" : "Something went wrong"),
  h("p", null, e.message),
  e.status === 503 ? h("p", null, "Check that the indexer is running and that INDEXER_URL points to it. The default port is 8787. It does not answer until the first catch-up finishes.") : null);

const WARMUP = "Reading the index. This can take a few minutes.";
function paint(nodes, scroll) {
  view.replaceChildren(...nodes.flat().filter((node) => node != null && node !== false));
  if (!scroll) return;
  const restore = restoreScroll;
  restoreScroll = null;
  if (restore != null) {
    requestAnimationFrame(() => window.scrollTo(0, restore));
    return;
  }
  view.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
export function render(...nodes) {
  view.dataset.ready = "1";
  view.setAttribute("aria-busy", "false");
  paint(nodes, true);
  concealPinsGithub();
}
function startup(message) {
  return h("div", { class: "startup", role: "status", "aria-live": "polite", "aria-busy": "true", "data-warmup": "1" },
    h("span", { class: "spinner", "aria-hidden": "true" }),
    h("p", null, message));
}
function showStartup(message) {
  const note = view.querySelector("[data-warmup] p");
  if (note) {
    if (note.textContent !== message) note.textContent = message;
    return;
  }
  if (view.dataset.ready === "1") return;
  view.setAttribute("aria-busy", "true");
  paint([startup(message)], false);
}

export const query = (s) => Object.fromEntries(new URLSearchParams(s || ""));
export const go = (path) => { location.hash = path; };

export function slicePage(items, offset) {
  const start = Math.max(0, offset);
  return { shown: items.slice(start, start + PAGE_SIZE), total: items.length, offset: start };
}

/* ---------- pages ---------- */

export function countedInscriptions(n) {
  return Number(n) === 1 ? "1 P2MR Inscription" : `${fmt(n)} P2MR Inscriptions`;
}

export function homeHero(item) {
  const label = inscriptionLabel(item.number);
  const href = item && SAFE_ID.test(item.id || "") ? `#/inscription/${item.id}` : "#/inscriptions";
  return h("article", { class: "home-hero" },
    h("h2", null, "LATEST P2MR INSCRIPTION"),
    h("a", { class: "hero-art", href }, contentFrame(item, 0)),
    h("span", { class: "cap" }, label));
}

function prose(text) {
  const lines = String(text).split("\n");
  const kids = [];
  lines.forEach((line, index) => {
    if (index) kids.push(h("br"));
    if (line) kids.push(line);
  });
  return kids;
}

function guideBlock(block) {
  if (block.kind === "ul") return h("ul", null, block.items.map((item) => h("li", null, prose(item))));
  if (block.kind === "code") return h("pre", null, h("code", null, block.text));
  if (block.kind === "steps") {
    return h("ol", { class: "steps" }, block.items.map((step) => h("li", null,
      h("span", { class: "step-k" }, step.label),
      step.text ? h("p", null, prose(step.text)) : null,
      step.code ? h("pre", null, h("code", null, step.code)) : null)));
  }
  return h("p", null, prose(block.text));
}

function guidePage(slug) {
  const known = guideSections.some((section) => section.id === slug);
  restoreScroll = null;
  render(
    h("article", { class: "guide" },
      h("header", { class: "guide-head" },
        h("h1", null, "How it works"),
        h("p", { class: "lede" }, "How to run this explorer on this computer.", h("br"), "This page does not read the indexer, so it stays available during the first catch-up."),
        slug && !known ? h("p", { class: "err", role: "alert" }, "That section is not on this page.") : null,
        h("nav", { class: "guide-toc", "aria-label": "On this page" },
          guideSections.map((section) => h("a", { href: `#/how-it-works/${section.id}`, "aria-current": section.id === slug ? "location" : null }, section.title)))),
      guideSections.map((section) => h("section", { id: section.id, "aria-labelledby": `guide-${section.id}` },
        h("h2", { id: `guide-${section.id}`, tabindex: "-1" }, section.title),
        section.blocks.map(guideBlock)))),
  );
  scrollGuideHeading(known ? document.getElementById(`guide-${slug}`) : null);
  placePinsGithub();
}

const routes = [
  [/^#\/?$/, home], [/^#\/inscriptions(?:\?(.*))?$/, inscriptionsPage], [/^#\/collection(?:\?(.*))?$/, collectionPage],
  [/^#\/how-it-works(?:\/([a-z0-9-]+))?$/, guidePage],
  [/^#\/qbit(?:\/([a-z0-9-]+))?$/, qbitPage],
  [new RegExp(`^#\\/${brand.piecePath}\\/(\\d+)$`), piecePage], [/^#\/number\/(\d+)$/, numberPage], [/^#\/inscription\/([0-9a-f]{64}i\d+)$/, inscriptionPage],
  [/^#\/address\/([0-9a-z]+)(?:\?(.*))?$/, addressPage], [/^#\/tx\/([0-9a-f]{64})(?:\?(.*))?$/, txPage], [/^#\/block\/(\w+)(?:\?(.*))?$/, blockPage],
];

function closeMenu(restoreFocus) {
  const toggle = document.getElementById("nav-toggle");
  const open = document.documentElement.classList.contains("nav-open");
  document.documentElement.classList.remove("nav-open");
  if (!toggle) return;
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-label", "Open menu");
  if (restoreFocus && open) toggle.focus();
}

function toggleMenu() {
  const toggle = document.getElementById("nav-toggle");
  if (!toggle) return;
  const open = !document.documentElement.classList.contains("nav-open");
  document.documentElement.classList.toggle("nav-open", open);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
}

function markNav() {
  closeMenu(false);
  const hash = location.hash || "#/";
  const collection = document.getElementById("nav-collection");
  const inscriptions = document.querySelector('nav a[href="#/inscriptions"]');
  const guide = document.getElementById("nav-guide");
  const qbit = document.getElementById("nav-qbit");
  const onCollection = hash.startsWith("#/collection") || hash.startsWith(`#/${brand.piecePath}/`);
  const onInscriptions = hash.startsWith("#/inscriptions") || hash.startsWith("#/inscription/") || hash.startsWith("#/number/");
  const onGuide = hash.startsWith("#/how-it-works");
  const onQbit = hash.startsWith("#/qbit");
  collection.toggleAttribute("aria-current", onCollection);
  if (onCollection) collection.setAttribute("aria-current", "page");
  inscriptions.toggleAttribute("aria-current", onInscriptions);
  if (onInscriptions) inscriptions.setAttribute("aria-current", "page");
  guide.toggleAttribute("aria-current", onGuide);
  if (onGuide) guide.setAttribute("aria-current", "page");
  if (qbit) {
    qbit.toggleAttribute("aria-current", onQbit);
    if (onQbit) qbit.setAttribute("aria-current", "page");
  }
}

function qbitPage(slug) {
  const known = qbitSections.some((section) => section.id === slug);
  restoreScroll = null;
  render(
    h("article", { class: "guide qbit-page" },
      h("header", { class: "guide-head" },
        h("img", { class: "qbit-page-logo", src: "/qbit-logo-full.svg", alt: "Qbit", width: "120", height: "52" }),
        h("p", { class: "lede" }, "The network this explorer reads.\nPINS is an independent protocol."),
        slug && !known ? h("p", { class: "err", role: "alert" }, "That section is not on this page.") : null,
        h("nav", { class: "guide-toc", "aria-label": "On this page" },
          qbitSections.map((section) => h("a", { href: `#/qbit/${section.id}`, "aria-current": section.id === slug ? "location" : null }, section.title)))),
      qbitSections.map((section) => h("section", { id: section.id, "aria-labelledby": `qbit-${section.id}` },
        h("h2", { id: `qbit-${section.id}`, tabindex: "-1" }, section.title),
        section.blocks.map((block) => block.kind === "cta"
          ? h("p", null, h("a", { class: "cta", href: block.href, target: "_blank", rel: "noopener noreferrer" }, block.label))
          : h("p", null, prose(block.text))))),
      h("nav", { class: "guide-toc", "aria-label": "Official Qbit pages" },
        qbitLinks.map((item) => h("a", { href: item.href, target: "_blank", rel: "noopener noreferrer" }, item.label)))));
  scrollGuideHeading(known ? document.getElementById(`qbit-${slug}`) : null);
}

function showWarmup() {
  showStartup(WARMUP);
}

async function runPage(fn, args, serial, first) {
  if (serial !== routeSerial) return;
  if (first) showStartup("Loading the index.");
  try {
    await fn(...args);
  } catch (e) {
    if (serial !== routeSerial || e?.name === "AbortError") return;
    if (e.status === 503 && /still loading/.test(e.message)) {
      showWarmup();
      retryTimer = setTimeout(() => { runPage(fn, args, serial, false); }, 1500);
      return;
    }
    if (serial === routeSerial) {
      view.setAttribute("aria-busy", "false");
      paint([errorBox(e)], false);
    }
  }
}

function leaveFor(next) {
  // Detail-to-detail hops and number/#N redirects must not replace the list the reader came from.
  if (hereHash && hereHash !== next && !isDetailHash(hereHash) && !isTransientHash(hereHash)) {
    listScroll.set(hereHash, window.scrollY);
    lastListHash = hereHash;
  }
  hereHash = next;
}

async function route() {
  releaseMedia();
  pageAbort.abort();
  pageAbort = new AbortController();
  pageSignal = pageAbort.signal;
  const serial = ++routeSerial;
  clearTimeout(retryTimer);
  markNav();
  const hash = location.hash || "#/";
  if (hereHash !== hash) leaveFor(hash);
  restoreScroll = !isDetailHash(hash) && listScroll.has(hash) ? listScroll.get(hash) : null;
  for (const [re, fn] of routes) {
    const m = re.exec(hash);
    if (!m) continue;
    if (fn === guidePage) {
      guidePage(m[1] || "");
      return;
    }
    if (fn === qbitPage) {
      qbitPage(m[1] || "");
      return;
    }
    await runPage(fn, m.slice(1), serial, true);
    return;
  }
  render(errorBox({ status: 404, message: "That page does not exist." }));
}

document.getElementById("search").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("q");
  if (!input.value.trim()) return;
  try {
    const found = await request(`/search?q=${encodeURIComponent(input.value)}`);
    input.value = "";
    go(found.path);
  } catch (err) {
    if (err?.name === "AbortError") return;
    render(errorBox(err));
  }
});

export async function refreshStatus(force = false) {
  if (document.hidden && !force) return;
  if (statusTask) return statusTask;
  statusTask = (async () => {
    try {
      status = await request("/status");
      const banner = document.getElementById("banner");
      const stale = status.snapshot?.stale;
      banner.hidden = !status.indexer.mock && !stale;
      banner.textContent = status.indexer.mock
        ? "Mock indexer with synthetic data. Development only, nothing here is on-chain."
        : stale ? "Showing the last consistent indexer snapshot. A newer read was not applied." : "";
      paintStatus(document.getElementById("foot"), status);
      void loadCollection();
      reserveFooter();
      if (document.querySelector(".home-gap-top")) fitHomeGaps();
    } catch (error) {
      if (error?.name === "AbortError") return;
      stateControl("");
      const foot = document.getElementById("foot");
      foot.replaceChildren(h("span", { class: "tag bad" }, h("span", { class: "tag-k" }, "Explorer"), h("span", { class: "tag-v" }, "unreachable")));
    }
  })().finally(() => { statusTask = null; });
  return statusTask;
}

window.addEventListener("hashchange", route);
window.addEventListener("resize", () => {
  if (window.innerWidth >= 1280) closeMenu(false);
  reserveFooter();
  syncHeaderOffset();
  if (document.querySelector(".home-gap-top")) fitHomeGaps();
  else placePinsGithub();
  if (guideAnchor?.isConnected) scrollGuideHeading(guideAnchor);
});
document.fonts?.ready.then(() => {
  reserveFooter();
  syncHeaderOffset();
  if (document.querySelector(".home-gap-top")) fitHomeGaps();
  else placePinsGithub();
  if (guideAnchor?.isConnected) scrollGuideHeading(guideAnchor);
});
document.addEventListener("fullscreenchange", () => {
  document.querySelectorAll(".viewer").forEach((viewer) => syncFullButton(viewer));
  if (!document.fullscreenElement) {
    const button = fullReturn && fullReturn.isConnected ? fullReturn : document.querySelector(".full-toggle");
    if (button && document.querySelector(".viewer")) button.focus();
  }
});
document.getElementById("nav-toggle")?.addEventListener("click", () => toggleMenu());
document.getElementById("explorer-nav")?.addEventListener("click", (event) => {
  if (event.target.closest("a")) closeMenu(false);
});
document.addEventListener("click", (event) => {
  if (!document.documentElement.classList.contains("nav-open")) return;
  if (event.target.closest("#explorer-nav, #nav-toggle")) return;
  closeMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey) return;
  if (document.documentElement.classList.contains("nav-open")) {
    event.preventDefault();
    closeMenu(true);
    return;
  }
  const enlarged = document.querySelector(".viewer.is-enlarged");
  if (enlarged || document.fullscreenElement?.classList?.contains("viewer")) {
    event.preventDefault();
    if (enlarged) clearEnlarge(enlarged);
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    const button = fullReturn && fullReturn.isConnected ? fullReturn : document.querySelector(".full-toggle");
    button?.focus();
    return;
  }
  const tag = event.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (!isDetailHash(location.hash || "")) return;
  event.preventDefault();
  location.hash = backHash(lastListHash, location.hash || "#/");
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshStatus(true); });
reserveFooter();
await refreshStatus(true);
setInterval(() => { void refreshStatus(); }, 10000);
route();

const themeButton = document.getElementById("theme");
const themeColor = document.querySelector('meta[name="theme-color"]');
function applyTheme(t) {
  const dark = t !== "light";
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  if (themeColor) themeColor.setAttribute("content", dark ? "#110e0c" : "#f3f1ec");
  const action = dark ? "Switch to light mode" : "Switch to dark mode";
  themeButton.setAttribute("aria-label", action);
  themeButton.setAttribute("title", action);
}
let savedTheme = null;
try { savedTheme = localStorage.getItem("pins-theme"); } catch { /* storage unavailable */ }
applyTheme(savedTheme === "light" ? "light" : "dark");
themeButton.addEventListener("click", () => {
  const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("pins-theme", next); } catch { /* ignore */ }
});

document.getElementById("q").placeholder = brand.searchPlaceholder;
