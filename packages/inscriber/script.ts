// SPDX-License-Identifier: Apache-2.0

/**
 * PINS-1 script and envelope encoding.
 *
 * Pushes inside the unexecuted OP_FALSE OP_IF branch are still limited to 520
 * bytes, so bodies and chunked metadata are split. The branch never places
 * those bytes on the stack.
 */

export const OP_FALSE = 0x00;
export const OP_IF = 0x63;
export const OP_ENDIF = 0x68;
export const OP_CHECKSIGPQC = 0xb3;
export const OP_PUSHDATA1 = 0x4c;
export const OP_PUSHDATA2 = 0x4d;
export const MARKER = new Uint8Array([0x70, 0x69, 0x6e, 0x73]);
export const MAX_PUSH = 520;
export const POSTAGE = 10_000n;

export type ScriptInstruction = {
  opcode: number;
  /** Data a push places, including the one-byte values of OP_1..OP_16. */
  data: Uint8Array | null;
};

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Minimal data push, or a deliberately non-minimal PUSHDATA1 when asked. */
export function pushBytes(data: Uint8Array, minimal = true): Uint8Array {
  if (!minimal && data.length <= 0xff) {
    return concatBytes([Uint8Array.of(OP_PUSHDATA1, data.length), data]);
  }
  if (data.length === 0) return Uint8Array.of(OP_FALSE);
  if (data.length === 1 && data[0] === 0x81) return Uint8Array.of(0x4f);
  if (data.length === 1 && data[0] >= 1 && data[0] <= 16) return Uint8Array.of(0x50 + data[0]);
  if (data.length <= 75) return concatBytes([Uint8Array.of(data.length), data]);
  if (data.length <= 0xff) return concatBytes([Uint8Array.of(OP_PUSHDATA1, data.length), data]);
  if (data.length <= 0xffff) {
    const head = new Uint8Array(3);
    head[0] = OP_PUSHDATA2;
    head[1] = data.length & 0xff;
    head[2] = (data.length >> 8) & 0xff;
    return concatBytes([head, data]);
  }
  const head = new Uint8Array(5);
  head[0] = 0x4e;
  new DataView(head.buffer).setUint32(1, data.length, true);
  return concatBytes([head, data]);
}

export function chunks(data: Uint8Array, size = MAX_PUSH): Uint8Array[] {
  if (data.length === 0) return [new Uint8Array()];
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += size) out.push(data.subarray(offset, offset + size));
  return out;
}

/** Little-endian pointer with trailing zero bytes removed. Zero is empty. */
export function encodePointer(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffffffffffffffffn) throw new Error("pointer does not fit in 8 bytes");
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0n) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return Uint8Array.from(bytes);
}

export type EnvelopeField = { tag: number; value: Uint8Array };

/** The tags PINS-1 §5.2 marks as chunked. Only the metadata field is. The reader joins the repeats of the same tag. */
const CHUNKED_TAGS: ReadonlySet<number> = new Set([5]);

/**
 * One PINS envelope. Tag 0 is reserved for the body separator and is not a field.
 * `minimal` is false only for the Q7 standardness probe.
 */
export function buildEnvelope(fields: EnvelopeField[], body: Uint8Array, minimal = true, marker: Uint8Array = MARKER): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(OP_FALSE, OP_IF), pushBytes(marker, minimal)];
  for (const field of fields) {
    if (field.tag < 1 || field.tag > 255) throw new Error("field tag must be one byte");
    // PINS-1 §5.3. A chunked field is written as a tag and a chunk of at most 520 bytes, repeated.
    // The reader joins the values of repeated tags in order. A field that is not chunked cannot
    // repeat, so a value above one push is refused instead of written in a form the reader misreads.
    if (CHUNKED_TAGS.has(field.tag)) {
      for (const piece of chunks(field.value)) parts.push(pushBytes(Uint8Array.of(field.tag), minimal), pushBytes(piece, minimal));
    } else {
      if (field.value.length > MAX_PUSH) throw new Error(`field ${field.tag} is longer than ${MAX_PUSH} bytes and is not chunked`);
      parts.push(pushBytes(Uint8Array.of(field.tag), minimal), pushBytes(field.value, minimal));
    }
  }
  parts.push(pushBytes(new Uint8Array(), minimal));
  for (const piece of chunks(body)) parts.push(pushBytes(piece, minimal));
  parts.push(Uint8Array.of(OP_ENDIF));
  return concatBytes(parts);
}

/** `<pubkey> OP_CHECKSIGPQC` plus the envelopes that this reveal publishes. */
export function revealLeaf(pubkey: Uint8Array, envelopes: Uint8Array[]): Uint8Array {
  if (pubkey.length !== 32) throw new Error("pubkey must be 32 bytes");
  return concatBytes([pushBytes(pubkey), Uint8Array.of(OP_CHECKSIGPQC), ...envelopes]);
}

/** Recovery leaf: the same check, and no envelope, so a spend reveals nothing. */
export function recoveryLeaf(pubkey: Uint8Array): Uint8Array {
  return revealLeaf(pubkey, []);
}

export function contentTypeField(mime: string): EnvelopeField {
  return { tag: 1, value: new TextEncoder().encode(mime) };
}

export function pointerField(value: bigint): EnvelopeField {
  return { tag: 2, value: encodePointer(value) };
}

export function metadataField(cbor: Uint8Array): EnvelopeField {
  return { tag: 5, value: cbor };
}

/** Decode a script. A truncated push returns null so the indexer drops the input. */
export function decodeScript(script: Uint8Array): ScriptInstruction[] | null {
  const out: ScriptInstruction[] = [];
  let i = 0;
  while (i < script.length) {
    const opcode = script[i];
    if (opcode === 0) {
      out.push({ opcode, data: new Uint8Array() });
      i += 1;
      continue;
    }
    if (opcode <= 75) {
      if (i + 1 + opcode > script.length) return null;
      out.push({ opcode, data: script.slice(i + 1, i + 1 + opcode) });
      i += 1 + opcode;
      continue;
    }
    if (opcode === OP_PUSHDATA1 || opcode === OP_PUSHDATA2 || opcode === 0x4e) {
      const width = opcode === OP_PUSHDATA1 ? 1 : opcode === OP_PUSHDATA2 ? 2 : 4;
      if (i + 1 + width > script.length) return null;
      let length = 0;
      let scale = 1;
      for (let b = 0; b < width; b += 1) {
        length += script[i + 1 + b] * scale;
        scale *= 256;
      }
      if (!Number.isSafeInteger(length) || length < 0 || i + 1 + width + length > script.length) return null;
      out.push({ opcode, data: script.slice(i + 1 + width, i + 1 + width + length) });
      const next = i + 1 + width + length;
      if (next <= i) return null;
      i = next;
      continue;
    }
    if (opcode === 0x4f) {
      out.push({ opcode, data: Uint8Array.of(0x81) });
      i += 1;
      continue;
    }
    if (opcode >= 0x51 && opcode <= 0x60) {
      out.push({ opcode, data: Uint8Array.of(opcode - 0x50) });
      i += 1;
      continue;
    }
    out.push({ opcode, data: null });
    i += 1;
  }
  return out;
}

export type ParsedEnvelope = {
  fields: { tag: number; value: Uint8Array }[];
  body: Uint8Array;
  flags: string[];
};

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

/**
 * PINS-1 §4.5: the key a reveal leaf binds, as lowercase hex, or "" when the leaf binds none. A leaf binds a key only
 * when it is exactly `<key:32> OP_CHECKSIGPQC` (`20 <32 bytes> b3`) followed by zero or more unexecuted data branches
 * `OP_FALSE OP_IF <push>* OP_ENDIF`, with `OP_FALSE` the single byte `0x00` and only push instructions inside. Such a
 * leaf can be spent only with a valid signature of that key. Any other code after the key check (`OP_DROP OP_1`,
 * `OP_NOT`, an `OP_ELSE` branch, an OP_SUCCESS opcode, a second key) could make the leaf spendable without it.
 */
export function leafSigningKey(script: Uint8Array | undefined): string {
  if (!script || script.length < 34 || script[0] !== 32 || script[33] !== OP_CHECKSIGPQC) return "";
  const program = decodeScript(script.subarray(34));
  if (!program) return "";
  let i = 0;
  while (i < program.length) {
    if (program[i].opcode !== OP_FALSE || program[i + 1]?.opcode !== OP_IF) return "";
    i += 2;
    while (i < program.length && program[i].data !== null) i += 1;
    if (program[i]?.opcode !== OP_ENDIF) return "";
    i += 1;
  }
  return Array.from(script.subarray(1, 33), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** PINS-1 §4. Walk every candidate. A failed candidate resumes one instruction later. */
export function parseEnvelopes(script: Uint8Array, expectedMarker: Uint8Array = MARKER): ParsedEnvelope[] {
  const program = decodeScript(script);
  if (!program) return [];
  const found: ParsedEnvelope[] = [];
  for (let j = 0; j < program.length; j += 1) {
    if (program[j].opcode !== OP_FALSE || program[j + 1]?.opcode !== OP_IF) continue;
    const marker = program[j + 2];
    if (!marker?.data || !sameBytes(marker.data, expectedMarker)) continue;
    let end = j + 3;
    let closed = false;
    for (; end < program.length; end += 1) {
      if (program[end].data === null) {
        if (program[end].opcode === OP_ENDIF) closed = true;
        break;
      }
    }
    if (!closed) continue;
    const pushes = program.slice(j + 3, end).map((instruction) => instruction.data ?? new Uint8Array());
    found.push(readFields(pushes));
    j = end;
  }
  return found;
}

function readFields(pushes: Uint8Array[]): ParsedEnvelope {
  const flags: string[] = [];
  let separator = -1;
  for (let i = 0; i < pushes.length; i += 2) {
    if (pushes[i].length === 0) {
      separator = i;
      break;
    }
  }
  if (separator < 0) {
    flags.push("no_body");
    separator = pushes.length;
  }
  const head = pushes.slice(0, separator);
  if (head.length % 2 === 1) {
    flags.push("incomplete_field");
    head.pop();
  }
  const fields: { tag: number; value: Uint8Array }[] = [];
  const seen = new Set<number>();
  // PINS-1 §5.3: the repeats of field 5 are its chunks, in order. They are collected here and joined once
  // at the end, so the work grows with the size of the field and not with the square of its chunk count.
  let metadata: { tag: number; value: Uint8Array } | undefined;
  const metadataChunks: Uint8Array[] = [];
  for (let i = 0; i < head.length; i += 2) {
    const tagBytes = head[i];
    const value = head[i + 1];
    if (tagBytes.length !== 1) {
      if (tagBytes[0] % 2 === 0) flags.push("opaque");
      continue;
    }
    const tag = tagBytes[0];
    if (tag % 2 === 0 && ![2].includes(tag)) flags.push("opaque");
    if (seen.has(tag) && tag !== 5) flags.push("duplicate_field");
    seen.add(tag);
    const existing = fields.find((field) => field.tag === tag);
    if (existing && tag === 5) metadataChunks.push(value);
    else if (!existing) {
      const field = { tag, value };
      fields.push(field);
      if (tag === 5) {
        metadata = field;
        metadataChunks.push(value);
      }
    }
  }
  if (metadata && metadataChunks.length > 1) metadata.value = concatBytes(metadataChunks);
  const bodyParts = pushes.slice(separator + 1);
  return { fields, body: concatBytes(bodyParts), flags };
}
