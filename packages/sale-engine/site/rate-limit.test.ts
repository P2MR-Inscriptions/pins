// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { clientKey } from "./client-key.ts";
import { CallerLimit } from "./rate-limit.ts";

test("every spelling of one IPv6 /64 is one key; IPv4 and IPv4-mapped addresses are the address", () => {
  const key = "2001:db8:0:1::/64";
  for (const ip of ["2001:db8:0:1::5", "2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd", "2001:DB8:0:1:ffff::1", "[2001:db8::1:0:0:9]", "2001:db8:0:1::5%eth0"])
    assert.equal(clientKey(ip), ip === "[2001:db8::1:0:0:9]" ? "2001:db8:0:0::/64" : key, ip);
  assert.equal(clientKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(clientKey("::1"), "0:0:0:0::/64");
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.notEqual(clientKey("2001:db8:0:1::5"), clientKey("2001:db8:0:2::5"));
});

test("the limit counts a whole /64 together and evicts the least recently seen callers one by one", () => {
  const limit = new CallerLimit(3, 60_000, 4);
  // Four addresses of one /64 share one allowance.
  assert.deepEqual(["2001:db8::1", "2001:db8::2", "2001:db8::3", "2001:db8::4"].map((ip) => limit.allow(ip, 0)), [true, true, true, false]);
  assert.equal(limit.allow("2001:db8::9", 60_001), true, "the window slides");
  // Bounded: a flood of new callers evicts the oldest, never the whole table; a busy caller seen recently stays.
  for (let i = 0; i < 3; i += 1) limit.allow(`198.51.100.${i}`, 60_002);
  assert.equal(limit.size, 4);
  limit.allow("2001:db8::9", 60_003);
  limit.allow("2001:db8::9", 60_003);
  assert.equal(limit.allow("2001:db8::9", 60_004), false, "still limited");
  limit.allow("192.0.2.1", 60_005);
  assert.equal(limit.size, 4);
  assert.equal(limit.allow("2001:db8::9", 60_006), false, "the recently seen /64 kept its count");
  assert.equal(limit.allow("198.51.100.0", 60_007), true, "the oldest caller was evicted and starts over");
});
test("IPv4-mapped addresses in hex form and IPv4-translated ones are the IPv4 address, not the ::1 bucket", () => {
  for (const ip of ["::ffff:cb00:7109", "0:0:0:0:0:ffff:cb00:7109", "::ffff:203.0.113.9", "::FFFF:CB00:7109", "::ffff:0:cb00:7109", "::ffff:0:203.0.113.9"])
    assert.equal(clientKey(ip), "203.0.113.9", ip);
  assert.notEqual(clientKey("::ffff:cb00:7109"), clientKey("::1"));
  assert.notEqual(clientKey("::ffff:cb00:7109"), clientKey("::ffff:cb00:710a"));
  // Not mapped: a normal /64 key.
  assert.equal(clientKey("::ffff:0:0:cb00:7109"), "0:0:0:ffff::/64");
  assert.equal(clientKey("64:ff9b::cb00:7109"), "64:ff9b:0:0::/64");
});
