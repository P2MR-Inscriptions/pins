// SPDX-License-Identifier: Apache-2.0
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { isLoopbackAddress, rateExempt } from "../server/net.ts";

let server: Server;
let port = 0;
let dualStack = true;

before(async () => {
  process.env.MANIFEST = "config/does-not-exist.json";
  process.env.HOST = "127.0.0.1";
  process.env.INDEXER_URL = "http://127.0.0.1:9";
  process.env.RATE_PER_MINUTE = "2";
  delete process.env.RATE_LIMIT_LOOPBACK;
  delete process.env.TRUST_PROXY;
  delete process.env.QBIT_RPC_URL;
  delete process.env.QBIT_RPC_USER;
  delete process.env.QBIT_RPC_PASSWORD;
  delete process.env.QBIT_CONF;
  const { createExplorer } = await import("../server/index.ts");
  server = createExplorer();
  // Every address, so the test can also connect from an address that is not loopback.
  try {
    await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "::", () => ok()); });
  } catch {
    dualStack = false;
    server = createExplorer();
    await new Promise<void>((ok) => server.listen(0, "0.0.0.0", () => ok()));
  }
  port = (server.address() as { port: number }).port;
});

after(() => { server.close(); });

/** One GET of a static file, from `host`, with the Host header of loopback so only the rate limit decides. */
function hit(host: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((ok, fail) => {
    const req = request({ host, port, path: "/style.css", headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => ok(res.statusCode ?? 0));
    });
    req.on("error", fail);
    req.end();
  });
}

function outsideAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return null;
}

test("isLoopbackAddress takes 127.0.0.0/8, ::1 and the IPv4-mapped form only", () => {
  for (const address of ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1", " 127.0.0.1 "]) {
    assert.equal(isLoopbackAddress(address), true, address);
  }
  for (const address of ["", "localhost", "10.0.0.1", "192.0.2.1", "::", "::2", "::ffff:10.0.0.1", "128.0.0.1", "127.0.0.256", "127.0.0.1.5", "fe80::1", "unknown"]) {
    assert.equal(isLoopbackAddress(address), false, address);
  }
});

test("rateExempt needs a loopback socket peer and no forwarding header", () => {
  assert.equal(rateExempt("127.0.0.1", {}, false), true);
  assert.equal(rateExempt("::1", {}, false), true);
  assert.equal(rateExempt("::ffff:127.0.0.1", {}, false), true);
  assert.equal(rateExempt(undefined, {}, false), false);
  assert.equal(rateExempt("192.0.2.7", {}, false), false);
  // A header can take the exemption away, never grant it.
  assert.equal(rateExempt("192.0.2.7", { "x-forwarded-for": "127.0.0.1" }, false), false);
  for (const name of ["x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip"]) {
    assert.equal(rateExempt("127.0.0.1", { [name]: "127.0.0.1" }, false), false, name);
  }
  // RATE_LIMIT_LOOPBACK=1 limits loopback too.
  assert.equal(rateExempt("127.0.0.1", {}, true), false);
});

test("a client on loopback is not rate-limited", async () => {
  for (let i = 0; i < 10; i += 1) assert.equal(await hit("127.0.0.1"), 200);
  if (dualStack) for (let i = 0; i < 5; i += 1) assert.equal(await hit("::1"), 200);
});

test("a request forwarded by a proxy on loopback is limited, and a spoofed X-Forwarded-For does not help", async () => {
  const forwarded = { "x-forwarded-for": "127.0.0.1" };
  assert.equal(await hit("127.0.0.1", forwarded), 200);
  assert.equal(await hit("127.0.0.1", forwarded), 200);
  assert.equal(await hit("127.0.0.1", forwarded), 429);
  assert.equal(await hit("127.0.0.1", { forwarded: "for=127.0.0.1" }), 429);
  // The direct local client is still exempt after that bucket is empty.
  assert.equal(await hit("127.0.0.1"), 200);
});

test("a client that is not on loopback is still limited", async (t) => {
  const address = outsideAddress();
  if (!address) { t.skip("no address outside loopback on this machine"); return; }
  assert.equal(await hit(address), 200);
  assert.equal(await hit(address), 200);
  assert.equal(await hit(address), 429);
  assert.equal(await hit(address, { "x-forwarded-for": "127.0.0.1" }), 429);
});
