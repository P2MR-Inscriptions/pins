// SPDX-License-Identifier: Apache-2.0
// Generates packages/indexer/name-key-tables.ts from the Unicode 17.0.0 UCD files in a directory given as the first argument.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const dir = process.argv[2];
const out = process.argv[3];
const files = ["UnicodeData.txt", "SpecialCasing.txt", "PropList.txt", "DerivedNormalizationProps.txt"];
const text = Object.fromEntries(files.map((f) => [f, readFileSync(dir + "/" + f, "utf8")]));
const sha = Object.fromEntries(files.map((f) => [f, createHash("sha256").update(readFileSync(dir + "/" + f)).digest("hex")]));
const hx = (n) => n.toString(16).toUpperCase();
const strip = (x) => x.replace(/^0+(?=.)/, "");
const decomp = [], ccc = [], lower = new Map();
for (const line of text["UnicodeData.txt"].split("\n")) {
  if (!line) continue;
  const f = line.split(";");
  const cp = parseInt(f[0], 16);
  if (f[1].endsWith(", First>") || f[1].endsWith(", Last>")) continue;
  const d = f[5].trim();
  if (d) decomp.push(hx(cp) + ":" + d.replace(/^<[^>]*>\s*/, "").split(/\s+/).map(strip).join(" "));
  if (f[3] !== "0") ccc.push(hx(cp) + ":" + f[3]);
  if (f[13]) lower.set(cp, [parseInt(f[13], 16)]);
}
for (const line of text["SpecialCasing.txt"].split("\n")) {
  const body = line.split("#")[0].trim();
  if (!body) continue;
  const f = body.split(";").map((x) => x.trim());
  if (f[4]) continue;
  const cp = parseInt(f[0], 16);
  const mapped = f[1] ? f[1].split(/\s+/).map((x) => parseInt(x, 16)) : [];
  if (mapped.length === 1 && mapped[0] === cp) continue;
  lower.set(cp, mapped);
}
const excl = [];
let inExcl = false;
for (const line of text["DerivedNormalizationProps.txt"].split("\n")) {
  if (line.startsWith("# Derived Property:")) inExcl = line.includes("Full_Composition_Exclusion");
  if (!inExcl) continue;
  const body = line.split("#")[0].trim();
  if (!body) continue;
  const [range, prop] = body.split(";").map((x) => x.trim());
  if (prop !== "Full_Composition_Exclusion") continue;
  const [a, b] = range.split("..").map((x) => parseInt(x, 16));
  for (let c = a; c <= (b ?? a); c += 1) excl.push(c);
}
const ws = [];
for (const line of text["PropList.txt"].split("\n")) {
  const body = line.split("#")[0].trim();
  if (!body) continue;
  const [range, prop] = body.split(";").map((x) => x.trim());
  if (prop !== "White_Space") continue;
  const [a, b] = range.split("..").map((x) => parseInt(x, 16));
  for (let c = a; c <= (b ?? a); c += 1) ws.push(c);
}
const canon = new Map();
for (const line of text["UnicodeData.txt"].split("\n")) {
  if (!line) continue;
  const f = line.split(";");
  const d = f[5].trim();
  if (!d || d.startsWith("<")) continue;
  canon.set(parseInt(f[0], 16), d.split(/\s+/).map((x) => parseInt(x, 16)));
}
const exclSet = new Set(excl);
const compose = [];
for (const [cp, d] of canon) {
  if (d.length !== 2 || exclSet.has(cp)) continue;
  compose.push(hx(d[0]) + " " + hx(d[1]) + ":" + hx(cp));
}
const lowerRows = [...lower].sort((a, b) => a[0] - b[0]).map(([cp, m]) => hx(cp) + ":" + m.map(hx).join(" "));
const tableSha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const tableHashes = {
  DECOMPOSITIONS: tableSha(decomp.join(";")),
  COMBINING_CLASSES: tableSha(ccc.join(";")),
  COMPOSITIONS: tableSha(compose.join(";")),
  LOWER_CASE: tableSha(lowerRows.join(";")),
  WHITE_SPACE: tableSha(ws.join(",")),
};
const result = `// SPDX-License-Identifier: Apache-2.0

/**
 * Unicode 17.0.0 data for the name key pins-name-key/1, generated once from the Unicode Character Database
 * by scripts/gen-name-key-tables.mjs and committed as plain data. The name key never reads host, Node or ICU data.
 * Each list is separated by ";". Code points are uppercase hex.
 *
 * The data comes from the Unicode Character Database, Unicode 17.0.0. Copyright (c) 1991-2025 Unicode, Inc.
 * Distributed under the Unicode License v3; see NOTICE.
 */

/** SHA-256 of each source file of the Unicode 17.0.0 UCD. */
export const UNICODE_SOURCE_SHA256 = {
${files.map((f) => `  "${f}": "${sha[f]}",`).join("\n")}
} as const;

/**
 * SHA-256 of each shipped table: the UTF-8 bytes of the exported string, or for WHITE_SPACE the decimal code points
 * joined by commas, in table order.
 */
export const NAME_KEY_TABLE_SHA256 = {
${Object.entries(tableHashes).map(([k, v]) => `  ${k}: "${v}",`).join("\n")}
} as const;

/** Decomposition mappings, compatibility and canonical: "<code point>:<mapping...>". Hangul syllables use the formulas of UAX #15. */
export const DECOMPOSITIONS = "${decomp.join(";")}";

/** Canonical combining classes other than 0: "<code point>:<class>". */
export const COMBINING_CLASSES = "${ccc.join(";")}";

/** Primary composites: "<first> <second>:<composite>". Full_Composition_Exclusion composites are left out. */
export const COMPOSITIONS = "${compose.join(";")}";

/** Lower case of each code point: UnicodeData.txt field 13 and the unconditional mappings of SpecialCasing.txt. */
export const LOWER_CASE = "${lowerRows.join(";")}";

/** The 25 code points with the White_Space property (PropList.txt). */
export const WHITE_SPACE: readonly number[] = [${ws.map((c) => "0x" + hx(c)).join(", ")}];
`;
writeFileSync(out, result);
console.log({ decomp: decomp.length, ccc: ccc.length, compose: compose.length, lower: lowerRows.length, excl: excl.length, ws: ws.length, bytes: result.length });
