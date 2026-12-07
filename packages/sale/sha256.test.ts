// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { hmacSha256, sha256, sha256Text } from "./sha256.ts";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

test("sha256 matches the FIPS 180-4 examples", () => {
  assert.equal(hex(sha256Text("")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(hex(sha256Text("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(hex(sha256Text("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("sha256 matches node:crypto at every length up to 300 bytes and on split inputs", () => {
  for (let length = 0; length <= 300; length += 1) {
    const data = randomBytes(length);
    assert.equal(hex(sha256(data)), createHash("sha256").update(data).digest("hex"), `length ${length}`);
    const cut = Math.floor(length / 3);
    assert.equal(hex(sha256(data.subarray(0, cut), data.subarray(cut))), createHash("sha256").update(data).digest("hex"));
  }
  const big = randomBytes(100_000);
  assert.equal(hex(sha256(big)), createHash("sha256").update(big).digest("hex"));
});

test("hmacSha256 matches RFC 4231 test case 2 and node:crypto", () => {
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  assert.equal(hex(hmacSha256(text("Jefe"), text("what do ya want "), text("for nothing?"))), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  for (let length = 0; length <= 100; length += 7) {
    const key = randomBytes(32);
    const data = randomBytes(length);
    assert.equal(hex(hmacSha256(key, data)), createHmac("sha256", key).update(data).digest("hex"));
  }
});
