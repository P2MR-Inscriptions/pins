// SPDX-License-Identifier: Apache-2.0

/**
 * The home page, and the placement of the footer, the GitHub link and the header.
 */

import { pinsSource } from "./guide.js";
import { h, openPage } from "./app-dom.js";
import { collectionRecord, collectionTitle, link, loadCollection } from "./app-labels.js";
import { cell } from "./app-media.js";
import { HOME_FETCH, HOME_SIDE, homeHero, refreshStatus, view } from "./app.js";

export async function home() {
  const page = openPage();
  const latest = await page.get(`/inscriptions?limit=${HOME_FETCH}`);
  if (!page.live()) return;
  await refreshStatus(true);
  await loadCollection();
  if (!page.live()) return;
  const items = latest.inscriptions;
  const hero = items[0];
  const side = hero ? items.slice(1).filter((item) => item.id !== hero.id).slice(0, HOME_SIDE) : [];
  const intro = h("section", { class: "home-intro" },
    h("h2", null, "READ FROM A QBIT NODE"),
    h("p", null, "This explorer shows P2MR Inscriptions that its indexer reads from a Qbit node.", h("br"), "It is read-only. It does not sign, broadcast, or keep a wallet."));
  const board = hero ? h("div", { class: "home-board" },
    h("div", { class: "home-stage" },
      homeHero(hero),
      side.length ? h("div", { class: "home-side" }, side.map((item, index) => cell(item, index + 1))) : null),
    h("div", { class: "home-links" },
      link("#/inscriptions", "Browse all P2MR Inscriptions →"),
      link("#/collection", `Open the ${collectionTitle(collectionRecord)} →`))) : null;
  page.show(
    h("div", { class: "home-gap home-gap-top", "aria-hidden": "true" }),
    intro,
    board ? h("div", { class: "home-gap home-gap-mid", "aria-hidden": "true" }) : null,
    board || h("p", { class: "muted" }, "No P2MR Inscriptions in this snapshot yet."));
  fitHomeGaps();
}

export function reserveFooter() {
  const foot = document.querySelector(".site-foot");
  if (!foot) return;
  document.documentElement.style.setProperty("--foot-space", `${foot.offsetHeight}px`);
}

export function fitHomeGaps() {
  const topEl = document.querySelector(".home-gap-top");
  const midEl = document.querySelector(".home-gap-mid");
  const intro = document.querySelector(".home-intro");
  const board = document.querySelector(".home-board");
  const header = document.querySelector(".top");
  const foot = document.querySelector(".site-foot");
  const banner = document.getElementById("banner");
  reserveFooter();
  if (!topEl || !intro || !header || !foot) return;
  const narrow = window.innerWidth < 640;
  const wantTop = narrow ? 32 : 160;
  const wantMid = narrow ? 20 : 80;
  const minTop = narrow ? 12 : 16;
  const minMid = narrow ? 8 : 12;
  const bannerH = banner && !banner.hidden ? banner.offsetHeight : 0;
  const padTop = parseFloat(getComputedStyle(view).paddingTop) || 0;
  const padBottom = parseFloat(getComputedStyle(view).paddingBottom) || 0;
  let gapTop = Math.max(0, wantTop - padTop);
  let gapMid = midEl ? wantMid : 0;
  const chrome = header.offsetHeight + bannerH + padTop + padBottom + foot.offsetHeight;
  const blocks = intro.offsetHeight + (board ? board.offsetHeight : 0);
  let overflow = gapTop + gapMid + blocks + chrome - window.innerHeight;
  const shrink = (px) => {
    const cutTop = Math.min(px, Math.max(0, gapTop - minTop));
    gapTop -= cutTop;
    px -= cutTop;
    const cutMid = Math.min(px, Math.max(0, gapMid - minMid));
    gapMid -= cutMid;
  };
  if (overflow > 0) shrink(overflow);
  const apply = () => {
    topEl.style.height = `${Math.round(gapTop)}px`;
    if (midEl) midEl.style.height = `${Math.round(gapMid)}px`;
  };
  apply();
  const extra = document.documentElement.scrollHeight - window.innerHeight;
  if (extra > 0) {
    shrink(extra);
    apply();
  }
  const title = intro.querySelector("h2");
  const half = Math.round(gapTop / 2);
  if (title) {
    title.dataset.gapShift = String(half);
    title.style.top = `${-half - 10}px`;
  }
  placePinsGithub();
  // Phones only. The upward title shift leaves a hole above the two intro lines.
  // Move that title down and the copy up. Tablet and desktop keep the shift above.
  const para = intro.querySelector("p");
  if (window.innerWidth < 768 && title && para) {
    title.style.top = `${Math.round((-half - 10) / 2)}px`;
    para.style.marginTop = "0.2rem";
  } else if (para) {
    para.style.marginTop = "";
  }
  balanceFeatureGaps();
}

function balanceFeatureGaps() {
  const hero = document.querySelector(".home-hero");
  if (!hero) return;
  hero.style.top = "";
  if (window.innerWidth >= 1280) return;
  const para = document.querySelector(".home-intro p");
  const heading = hero.querySelector("h2");
  const cap = hero.querySelector(".cap");
  const side = document.querySelector(".home-side");
  if (!para || !heading || !cap || !side) return;
  const range = document.createRange();
  range.selectNodeContents(para);
  const lines = [...range.getClientRects()].filter((rect) => rect.width > 2);
  const textBottom = lines.length ? lines[lines.length - 1].bottom : para.getBoundingClientRect().bottom;
  const above = heading.getBoundingClientRect().top - textBottom;
  const below = side.getBoundingClientRect().top - cap.getBoundingClientRect().bottom;
  const shift = Math.round((above - below) / 2);
  if (shift > 0) hero.style.top = `${-shift}px`;
}

function ensurePinsGithub() {
  let link = document.getElementById("pins-github");
  if (link) return link;
  link = h("a", {
    id: "pins-github",
    class: "pins-github",
    href: pinsSource.href,
    target: "_blank",
    rel: "noopener noreferrer",
  }, h("img", { src: "/github-mark.svg", alt: "", width: "20", height: "20" }), pinsSource.label);
  document.body.append(link);
  return link;
}

export function concealPinsGithub() {
  const link = document.getElementById("pins-github");
  if (!link) return;
  link.classList.remove("is-placed");
}

function textRect(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const rect = range.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1 ? rect : el.getBoundingClientRect();
}

function overlaps(link, el) {
  const a = link.getBoundingClientRect();
  const b = textRect(el);
  return a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
}

function pinGithub(link, parent, top, horizontal) {
  parent.append(link);
  link.style.top = `${Math.round(top)}px`;
  link.style.left = horizontal.left ?? "auto";
  link.style.right = horizontal.right ?? "auto";
  link.style.transform = horizontal.transform ?? "none";
  link.classList.add("is-placed");
}

export function placePinsGithub() {
  const link = ensurePinsGithub();
  link.classList.remove("is-placed");
  const hash = location.hash || "#/";
  const onHome = hash === "#/" || hash === "#";
  if (!onHome || !document.querySelector(".home-intro")) return;
  if (!placeGithubHome(link)) placeGithubTheme(link);
}

function placeGithubHome(link) {
  const intro = document.querySelector(".home-intro");
  const title = intro?.querySelector("h2");
  const para = intro?.querySelector("p");
  if (!intro || !title || !para || title.dataset.gapShift == null) return false;
  const half = Number(title.dataset.gapShift);
  const titleH = title.offsetHeight;
  const paraMargin = parseFloat(getComputedStyle(para).marginTop) || 0;
  const gap = half + paraMargin;
  if (gap < link.offsetHeight + 8) return false;
  const top = titleH - half + (gap - link.offsetHeight) / 2;
  pinGithub(link, intro, top, { left: "50%", transform: "translateX(-50%)" });
  if (overlaps(link, title) || overlaps(link, para)) {
    link.classList.remove("is-placed");
    return false;
  }
  return true;
}

function placeGithubTheme(link) {
  const header = document.querySelector(".top");
  const theme = document.getElementById("theme");
  if (!header || !theme) return false;
  const hr = header.getBoundingClientRect();
  const tr = theme.getBoundingClientRect();
  const top = tr.top - hr.top + Math.max(0, (tr.height - link.offsetHeight) / 2);
  const left = tr.right - hr.left + 10;
  if (left < 0 || left + link.offsetWidth > hr.width - 8) return false;
  pinGithub(link, header, top, { left: `${Math.round(left)}px` });
  const blocked = [...header.querySelectorAll("a, button, input")].some((el) => el !== link && !link.contains(el) && overlaps(link, el));
  if (blocked) link.classList.remove("is-placed");
  return link.classList.contains("is-placed");
}

export function headerOffset() {
  const header = document.querySelector(".top");
  return (header ? header.offsetHeight : 0) + 12;
}

export function syncHeaderOffset() {
  document.documentElement.style.setProperty("--header-offset", `${headerOffset()}px`);
}
