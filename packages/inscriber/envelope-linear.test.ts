// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  MARKER,
  OP_ENDIF,
  OP_FALSE,
  OP_IF,
  buildEnvelope,
  concatBytes,
  contentTypeField,
  decodeScript,
  metadataField,
  parseEnvelopes,
  pushBytes,
  revealLeaf,
} from "./script.ts";

const EMPTY = new Uint8Array();

/** An envelope from raw pushes, so a test can place an empty push anywhere. */
function envelopeOf(pushes: Uint8Array[]): Uint8Array {
  return concatBytes([Uint8Array.of(OP_FALSE, OP_IF), pushBytes(MARKER), ...pushes.map((push) => pushBytes(push)), Uint8Array.of(OP_ENDIF)]);
}

const tag5 = Uint8Array.of(5);
const bytes = (...values: number[]) => Uint8Array.of(...values);

function fieldsOf(script: Uint8Array) {
  return parseEnvelopes(script).map((envelope) => ({
    fields: envelope.fields.map((field) => [field.tag, [...field.value]]),
    body: [...envelope.body],
    flags: envelope.flags,
  }));
}

test("field 5 with no push, one push, and one empty push", () => {
  assert.deepEqual(fieldsOf(envelopeOf([EMPTY, bytes(1)])), [{ fields: [], body: [1], flags: [] }]);
  assert.deepEqual(fieldsOf(envelopeOf([tag5, bytes(0xaa, 0xbb), EMPTY])), [{ fields: [[5, [0xaa, 0xbb]]], body: [], flags: [] }]);
  // An empty field 5 is present, with an empty value.
  assert.deepEqual(fieldsOf(envelopeOf([tag5, EMPTY, EMPTY])), [{ fields: [[5, []]], body: [], flags: [] }]);
});

test("many pushes of field 5 are joined in order, empty pushes included", () => {
  const pushes: Uint8Array[] = [tag5, bytes(1)];
  for (let i = 2; i <= 300; i += 1) pushes.push(tag5, i % 7 === 0 ? EMPTY : bytes(i & 0xff, i >> 8));
  pushes.push(EMPTY, bytes(9));
  const [parsed] = fieldsOf(envelopeOf(pushes));
  const expected: number[] = [1];
  for (let i = 2; i <= 300; i += 1) if (i % 7 !== 0) expected.push(i & 0xff, i >> 8);
  assert.deepEqual(parsed, { fields: [[5, expected]], body: [9], flags: [] });

  // Only empty pushes: the field is present and empty.
  assert.deepEqual(fieldsOf(envelopeOf([tag5, EMPTY, tag5, EMPTY, tag5, EMPTY, EMPTY])), [{ fields: [[5, []]], body: [], flags: [] }]);
  // Empty first push, then data.
  assert.deepEqual(fieldsOf(envelopeOf([tag5, EMPTY, tag5, bytes(4), tag5, EMPTY, tag5, bytes(5), EMPTY])), [{ fields: [[5, [4, 5]]], body: [], flags: [] }]);
});

test("field 5 interleaved with other fields keeps its place and joins only its own chunks", () => {
  const parsed = fieldsOf(
    envelopeOf([
      bytes(1), bytes(0x74),
      tag5, bytes(1, 2),
      bytes(2), bytes(3),
      tag5, EMPTY,
      bytes(1), bytes(0x75),
      tag5, bytes(4),
      bytes(7), bytes(8),
      bytes(7), bytes(9),
      EMPTY,
      tag5, bytes(0xff),
    ]),
  );
  assert.deepEqual(parsed, [{ fields: [[1, [0x74]], [5, [1, 2, 4]], [2, [3]], [7, [8]]], body: [5, 0xff], flags: ["duplicate_field", "duplicate_field"] }]);
});

test("a dangling field 5 tag, with and without a body, and a field 5 after the separator", () => {
  assert.deepEqual(fieldsOf(envelopeOf([tag5, bytes(1), tag5])), [{ fields: [[5, [1]]], body: [], flags: ["no_body", "incomplete_field"] }]);
  assert.deepEqual(fieldsOf(envelopeOf([tag5])), [{ fields: [], body: [], flags: ["no_body", "incomplete_field"] }]);
  // No separator at all: every push is a field, and the body is empty.
  assert.deepEqual(fieldsOf(envelopeOf([tag5, bytes(1), tag5, bytes(2)])), [{ fields: [[5, [1, 2]]], body: [], flags: ["no_body"] }]);
});

test("a truncated push drops the whole script, and an unclosed envelope is not read", () => {
  const whole = envelopeOf([tag5, bytes(1, 2, 3), tag5, bytes(4), EMPTY, bytes(5)]);
  assert.equal(parseEnvelopes(whole).length, 1);
  // Cut inside the last push of the body.
  const cut = concatBytes([whole.subarray(0, whole.length - 1), bytes(3)]);
  assert.deepEqual(parseEnvelopes(cut), []);
  const unclosed = whole.subarray(0, whole.length - 1);
  assert.deepEqual(parseEnvelopes(unclosed), []);
  // A truncated PUSHDATA length.
  assert.deepEqual(parseEnvelopes(concatBytes([whole, bytes(0x4c)])), []);
});

test("two envelopes in one leaf each join their own field 5", () => {
  const leaf = revealLeaf(new Uint8Array(32).fill(2), [
    envelopeOf([tag5, bytes(1), tag5, bytes(2), EMPTY]),
    envelopeOf([bytes(1), bytes(3), tag5, bytes(4), tag5, bytes(5), tag5, bytes(6), EMPTY, bytes(7)]),
  ]);
  assert.deepEqual(fieldsOf(leaf), [
    { fields: [[5, [1, 2]]], body: [], flags: [] },
    { fields: [[1, [3]], [5, [4, 5, 6]]], body: [7], flags: [] },
  ]);
});

/**
 * The simple concatenation semantics, written independently: every push of field 5 adds its bytes to the
 * value of the first field 5, in order. Used as the reference of the differential check.
 */
function referenceEnvelopes(script: Uint8Array): { fields: [number, number[]][]; body: number[]; flags: string[] }[] {
  const program = decodeScript(script);
  if (!program) return [];
  const out: { fields: [number, number[]][]; body: number[]; flags: string[] }[] = [];
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
  for (let j = 0; j < program.length; j += 1) {
    if (program[j].opcode !== OP_FALSE || program[j + 1]?.opcode !== OP_IF) continue;
    const marker = program[j + 2];
    if (!marker?.data || !same(marker.data, MARKER)) continue;
    let end = j + 3;
    let closed = false;
    for (; end < program.length; end += 1) {
      if (program[end].data === null) {
        if (program[end].opcode === OP_ENDIF) closed = true;
        break;
      }
    }
    if (!closed) continue;
    const pushes = program.slice(j + 3, end).map((instruction) => Array.from(instruction.data ?? EMPTY));
    const flags: string[] = [];
    let separator = pushes.length;
    let noBody = true;
    for (let i = 0; i < pushes.length; i += 2) {
      if (pushes[i].length === 0) {
        separator = i;
        noBody = false;
        break;
      }
    }
    if (noBody) flags.push("no_body");
    const head = pushes.slice(0, separator);
    if (head.length % 2 === 1) {
      flags.push("incomplete_field");
      head.pop();
    }
    const fields: [number, number[]][] = [];
    const seen = new Set<number>();
    for (let i = 0; i < head.length; i += 2) {
      const tagBytes = head[i];
      const value = head[i + 1];
      if (tagBytes.length !== 1) {
        if (tagBytes[0] % 2 === 0) flags.push("opaque");
        continue;
      }
      const tag = tagBytes[0];
      if (tag % 2 === 0 && tag !== 2) flags.push("opaque");
      if (seen.has(tag) && tag !== 5) flags.push("duplicate_field");
      seen.add(tag);
      const existing = fields.find((field) => field[0] === tag);
      if (existing && tag === 5) existing[1] = existing[1].concat(value);
      else if (!existing) fields.push([tag, value.slice()]);
    }
    out.push({ fields, body: pushes.slice(separator + 1).flat(), flags });
    j = end;
  }
  return out;
}

/** Small deterministic generator (xorshift32). */
function generator(seed: number) {
  let state = seed >>> 0 || 1;
  return (bound: number) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % bound;
  };
}

test("differential parity with the simple concatenation semantics on 20,000 random scripts", () => {
  const next = generator(0x5eed1234);
  const randomPush = (): Uint8Array => {
    const pick = next(10);
    if (pick < 2) return EMPTY;
    if (pick < 5) return bytes(next(8)); // tags 0..7, and small values
    if (pick < 6) return bytes(5);
    const length = next(pick < 9 ? 6 : 80);
    return Uint8Array.from({ length }, () => next(256));
  };
  let withLongField5 = 0;
  let envelopes = 0;
  for (let round = 0; round < 20000; round += 1) {
    const parts: Uint8Array[] = [];
    if (next(3) === 0) parts.push(pushBytes(new Uint8Array(32).fill(1)), bytes(0xb3));
    const count = 1 + next(3);
    for (let e = 0; e < count; e += 1) {
      const pushes: Uint8Array[] = [];
      const length = next(round % 4 === 0 ? 400 : 24);
      if (length > 100) withLongField5 += 1;
      for (let p = 0; p < length; p += 1) pushes.push(randomPush());
      const encoded = pushes.map((push) => (next(12) === 0 && push.length <= 75 ? concatBytes([bytes(0x4c, push.length), push]) : pushBytes(push)));
      parts.push(bytes(OP_FALSE, OP_IF));
      if (next(20) !== 0) parts.push(pushBytes(next(15) === 0 ? bytes(1, 2) : MARKER));
      parts.push(...encoded);
      if (next(25) !== 0) parts.push(bytes(OP_ENDIF));
      else if (next(2) === 0) parts.push(bytes(0x6b));
    }
    let script = concatBytes(parts);
    const cut = next(30);
    if (cut === 0) script = script.subarray(0, next(script.length + 1));
    else if (cut === 1) script = concatBytes([script, bytes(0x4d, 0x10)]);
    const expected = referenceEnvelopes(script);
    envelopes += expected.length;
    assert.deepEqual(fieldsOf(script), expected, `round ${round}`);
  }
  assert.ok(withLongField5 > 1000, `long field 5 envelopes: ${withLongField5}`);
  assert.ok(envelopes > 10000, `envelopes read: ${envelopes}`);
});

test("a built field 5 of many chunks reads back whole", () => {
  const value = Uint8Array.from({ length: 520 * 40 + 3 }, (_, index) => (index * 31 + 7) % 256);
  const [parsed] = parseEnvelopes(buildEnvelope([contentTypeField("image/png"), metadataField(value)], bytes(1)));
  assert.deepEqual([...(parsed.fields.find((field) => field.tag === 5)?.value ?? [])], [...value]);
});

/**
 * One envelope with 49,900 pushes of 74 bytes in field 5 and no separator: 3,792,408 bytes and 99,804
 * instructions, inside the limits of 4 MB and 100,000 instructions.
 */
function adversarialScript(): { script: Uint8Array; expected: Uint8Array } {
  const chunk = Uint8Array.from({ length: 74 }, (_, index) => (index * 13 + 5) % 256);
  const parts: Uint8Array[] = [bytes(OP_FALSE, OP_IF), pushBytes(MARKER)];
  for (let i = 0; i < 49900; i += 1) parts.push(pushBytes(tag5), pushBytes(chunk));
  parts.push(bytes(OP_ENDIF));
  const expected = new Uint8Array(49900 * 74);
  for (let i = 0; i < 49900; i += 1) expected.set(chunk, i * 74);
  return { script: concatBytes(parts), expected };
}

function checkAdversarial(script: Uint8Array, expected: Uint8Array) {
  const found = parseEnvelopes(script);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].flags, ["no_body"]);
  assert.equal(found[0].fields.length, 1);
  assert.equal(found[0].fields[0].tag, 5);
  assert.equal(found[0].body.length, 0);
  const value = found[0].fields[0].value;
  assert.equal(value.length, expected.length);
  assert.ok(value.every((byte, index) => byte === expected[index]), "field 5 value differs");
}

// The time limits are generous hang guards: the linear reader takes well under a second, while copying the
// value again at every push took tens of seconds. They only fail on a return of that quadratic cost.
test("a field 5 of 49,900 pushes (3.84 MB, 99,804 instructions) is read in linear time", () => {
  const { script, expected } = adversarialScript();
  assert.equal(script.length, 3792408);
  assert.equal(decodeScript(script)?.length, 99804);
  const start = performance.now();
  checkAdversarial(script, expected);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 10000, `one script took ${elapsed.toFixed(0)} ms`);
});

test("four such scripts in a row are read in linear time", () => {
  const { script, expected } = adversarialScript();
  const start = performance.now();
  for (let i = 0; i < 4; i += 1) checkAdversarial(script, expected);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 30000, `four scripts took ${elapsed.toFixed(0)} ms`);
});
