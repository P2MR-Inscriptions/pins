// SPDX-License-Identifier: Apache-2.0

/** The name key vectors of docs/specs/vectors/name-key.json (pins-name-key/1), built with the reference name key. */
import { createHash } from "node:crypto";
import { fromCodePoints, keyHash, nameKeyPoints } from "../packages/indexer/name-key.ts";

const cp = (text: string): string[] => Array.from(text, (ch) => (ch.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0"));

const ROWS: [string, string][] = [
  ["Flatbits", "flatbits"], ["FLATBITS", "flatbits"], ["flat bits", "flatbits"], [" Flatbits ", "flatbits"],
  ["\uFF26\uFF4C\uFF41\uFF54\uFF42\uFF49\uFF54\uFF53", "flatbits"], ["flat\u00A0bits", "flatbits"], ["flat\u3000bits", "flatbits"],
  ["F" + " ".repeat(100) + "latbits", "flatbits"],
  ["\u0130", "i\u0307"], ["\u0131", "\u0131"], ["\u212A", "k"], ["\uFB01", "fi"], ["\u1E9E", "\u00DF"],
  ["e\u0301", "\u00E9"], ["\u00E9", "\u00E9"], ["\u13A0", "\uAB70"], ["\u180E", "\u180E"], ["   ", ""], ["\u00A0", ""],
  ["\u039F\u0394\u039F\u03A3", "\u03BF\u03B4\u03BF\u03C3"], ["\u03BF\u03B4\u03BF\u03C3", "\u03BF\u03B4\u03BF\u03C3"], ["\u03BF\u03B4\u03BF\u03C2", "\u03BF\u03B4\u03BF\u03C3"],
  ["\u039F\u0394\u039F\u03A3 \u0391", "\u03BF\u03B4\u03BF\u03C3\u03B1"], ["\u039F\u0394\u039F\u03A3\u0391", "\u03BF\u03B4\u03BF\u03C3\u03B1"],
  ["\u039F\u0394\u039F\u03A3 \u0391\u0392", "\u03BF\u03B4\u03BF\u03C3\u03B1\u03B2"], ["\u039F\u0394\u039F\u03A3\u0391\u0392", "\u03BF\u03B4\u03BF\u03C3\u03B1\u03B2"],
  ["\u03C2", "\u03C3"], ["\u03C3", "\u03C3"], ["\u03A3", "\u03C3"], ["\u03BF\u03B4\u03BF\u03C2\u03B1", "\u03BF\u03B4\u03BF\u03C3\u03B1"], ["\u039F\u0394\u039F\u03A3\u200B", "\u03BF\u03B4\u03BF\u03C3\u200B"],
  ["e \u0301", "\u00E9"], ["e\u00B4", "\u00E9"], ["\u1100 \u1161", "\uAC00"], ["\uAC00", "\uAC00"], ["\u1100\u1161", "\uAC00"],
  ["\u{1D400}", "a"], ["H\u0331", "\u1E96"], ["a\u0085b", "ab"], ["a\u2028b", "ab"], ["\u{10400}", "\u{10428}"],
  ["\uFDFA", "\u0635\u0644\u0649\u0627\u0644\u0644\u0647\u0639\u0644\u064A\u0647\u0648\u0633\u0644\u0645"],
  ["a\u0301\u0323", "\u1EA1\u0301"], ["a\u0323\u0301", "\u1EA1\u0301"], ["\uA7CE", "\uA7CF"], ["\u{16EA0}", "\u{16EBB}"],
  ["Flat\u200Bbits", "flat\u200Bbits"], ["\uFEFFFlatbits", "\uFEFFflatbits"], ["\u202EFlatbits", "\u202Eflatbits"],
  ["Flatbits\u{E0041}", "flatbits\u{E0041}"], ["Fl\u0430tbits", "fl\u0430tbits"],
  ["\u2800", "\u2800"], ["\u3164", "\u1160"], ["\uFFA0", "\u1160"], ["\u115F", "\u115F"], ["\u00AD", "\u00AD"], ["\u034F", "\u034F"],
];

const WHITE_SPACE = [0x9, 0xA, 0xB, 0xC, 0xD, 0x20, 0x85, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000];

export function nameKeyVectors(): Record<string, unknown> {
  const rows = [...ROWS];
  for (const w of WHITE_SPACE) rows.push(["a" + String.fromCodePoint(w) + "b", "ab"]);
  const hash = createHash("sha256");
  let count = 0;
  for (let point = 0; point <= 0x10ffff; point += 1) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const bytes = Buffer.from(fromCodePoints(nameKeyPoints(String.fromCodePoint(point))), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
    count += 1;
  }
  return {
    rule: "pins-name-fcfs/1",
    keyVersion: "pins-name-key/1",
    unicodeVersion: "17.0.0",
    note: "Inputs and keys are lists of code points, uppercase hex. An empty key means the name is unkeyed. The last 25 rows are one for each White_Space code point.",
    keyHash: { label: "pins-name-key/1", separator: "00", key: "flatbits", sha256: keyHash("flatbits") },
    differentFromFlatbits: ["flat-bits", "f1atbits", "Flatbit"].map(cp),
    scalarDigest: {
      encoding: "For every Unicode scalar value from 0 to 10FFFF, skipping D800..DFFF, in ascending order: the byte length of the UTF-8 key as a 4-byte big-endian integer, then the UTF-8 key. SHA-256 of the concatenation.",
      count,
      sha256: hash.digest("hex"),
    },
    vectors: rows.map(([input]) => ({ input: cp(input), key: cp(fromCodePoints(nameKeyPoints(input))) })),
  };
}
