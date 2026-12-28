// SPDX-License-Identifier: Apache-2.0

/**
 * Every JSON answer of the read-only API, errors included, leaves with the fixed JSON content type and the security
 * headers. A refused query parameter is not repeated in the error. `/content/{id}` still sends the stored bytes with
 * the recorded content type and the same security headers.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { startApi } from "./api.ts";
import { addressOf } from "./address.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { Store } from "./store.ts";

const PUBKEY = new Uint8Array(32).fill(9);
const SCRIPT = (() => {
  const script = new Uint8Array(34);
  script[0] = 0x52;
  script[1] = 0x20;
  script.set(new Uint8Array(32).fill(4), 2);
  return script;
})();
const BODY = Uint8Array.of(0x3c, 0x73, 0x76, 0x67, 0x3e, 0x00, 0xff, 0x3c);

function block(partial: Omit<ChainBlock, "subsidy">): ChainBlock {
  return { subsidy: 50n, ...partial };
}

function coinbase(txid: string): ChainTx {
  return { txid, inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: SCRIPT }] };
}

type Raw = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer };

function get(url: string, method = "GET"): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

function assertJsonHeaders(answer: Raw, path: string): void {
  assert.equal(answer.headers["content-type"], "application/json; charset=utf-8", path);
  assert.equal(answer.headers["x-content-type-options"], "nosniff", path);
  assert.equal(answer.headers["content-security-policy"], "default-src 'none'; sandbox", path);
  assert.equal(answer.headers["cache-control"], "no-store", path);
}

test("JSON answers keep the fixed JSON headers, refused parameters are not repeated, and content bytes are unchanged", async () => {
  const store = new Store(":memory:", { network: "regtest" });
  store.bindActivation(1);
  store.commit(block({
    hash: "a",
    height: 1,
    txs: [coinbase("c1"), {
      txid: "t1",
      inputs: [{ prevTxid: "00", prevVout: 0, value: 20_000n, leafScript: itemsLeaf(PUBKEY, [{ body: BODY, contentType: "image/svg+xml" }]) }],
      outputs: [{ value: 10_000n, script: SCRIPT }],
    }],
  }));
  const api = await startApi(store, 0, "regtest");
  try {
    const rows = JSON.parse((await get(api.url + "/inscriptions")).body.toString("utf8")) as { inscriptions: { id: string }[] };
    assert.equal(rows.inscriptions.length, 1);
    const id = rows.inscriptions[0].id;

    // Unknown, repeated and malformed query parameters, with names that look like markup.
    const refused: [string, number, string][] = [
      ["/names?%3Cscript%3Ealert(1)%3C%2Fscript%3E=1", 400, "unknown query parameter"],
      ["/names?<script>alert(1)</script>=1", 400, "unknown query parameter"],
      ["/names?%22%3E%3Cimg%20src=x%20onerror=alert(1)%3E=1", 400, "unknown query parameter"],
      ["/names?name=a&name=%3Cscript%3E=b", 400, "repeated query parameter"],
      ["/names?limit=%3Cscript%3E", 400, "limit must be a whole number from 1 to 500"],
      ["/names?name", 400, "query parameter without ="],
      ["/inscriptions?limit=0", 400, "offset must be a whole number from 0 and limit a whole number from 1 to 1000"],
      ["/activity?%3Cscript%3E=1", 400, "unknown or repeated parameter"],
      ["/nothing?%3Cscript%3E=1", 404, "not found"],
      ["/content/%zz", 400, "bad escape in the path"],
    ];
    for (const [path, status, error] of refused) {
      const answer = await get(api.url + path);
      assert.equal(answer.status, status, path);
      assertJsonHeaders(answer, path);
      const text = answer.body.toString("utf8");
      assert.equal((JSON.parse(text) as { error: string }).error, error, path);
      assert.ok(!/script|img|alert/i.test(text), path + " -> " + text);
    }

    const post = await get(api.url + "/status", "POST");
    assert.equal(post.status, 405);
    assertJsonHeaders(post, "POST /status");

    // Successful JSON answers, including the collection routes and the tip header.
    for (const path of ["/status", "/inscriptions", "/collection", "/pieces", "/names", "/names?name=x", "/inscription/" + id, "/activity"]) {
      const answer = await get(api.url + path);
      assert.equal(answer.status, 200, path);
      assertJsonHeaders(answer, path);
      assert.match(String(answer.headers["x-indexed-tip"]), /^1:.+$/, path);
      JSON.parse(answer.body.toString("utf8"));
    }

    // The bytes of the P2MR Inscription, exactly as stored, with the recorded content type.
    const content = await get(api.url + "/content/" + id);
    assert.equal(content.status, 200);
    assert.deepEqual(new Uint8Array(content.body), BODY);
    assert.equal(content.headers["content-type"], "image/svg+xml");
    assert.equal(content.headers["x-content-type-options"], "nosniff");
    assert.equal(content.headers["content-security-policy"], "default-src 'none'; sandbox");
    assert.equal(content.headers["cache-control"], "no-store");
  } finally {
    await api.close();
    store.close();
  }
});

test("activity address answers name the canonical address and a fixed direction, and refused input is not repeated", async () => {
  const store = new Store(":memory:", { network: "regtest" });
  store.bindActivation(1);
  store.commit(block({
    hash: "a",
    height: 1,
    txs: [coinbase("c1"), {
      txid: "t1",
      inputs: [{ prevTxid: "00", prevVout: 0, value: 20_000n, leafScript: itemsLeaf(PUBKEY, [{ body: BODY, contentType: "image/svg+xml" }]) }],
      outputs: [{ value: 10_000n, script: SCRIPT }],
    }],
  }));
  const api = await startApi(store, 0, "regtest");
  try {
    const address = addressOf(SCRIPT, "regtest");
    const upper = address.toUpperCase();
    const script = "script:51" + "ab".repeat(3);
    const cases: [string, string, string][] = [
      ["/address/" + address + "/activity", address, "all"],
      ["/address/" + upper + "/activity?direction=sent", address, "sent"],
      ["/address/activity?address=" + encodeURIComponent(upper) + "&direction=received", address, "received"],
      ["/address/" + script + "/activity?direction=all", script, "all"],
      ["/address/activity?address=" + encodeURIComponent(script), script, "all"],
    ];
    for (const [path, expectedAddress, expectedDirection] of cases) {
      const answer = await get(api.url + path);
      assert.equal(answer.status, 200, path + " -> " + answer.body.toString("utf8"));
      assertJsonHeaders(answer, path);
      const body = JSON.parse(answer.body.toString("utf8")) as { address: string; direction: string };
      assert.equal(body.address, expectedAddress, path);
      assert.equal(body.direction, expectedDirection, path);
    }

    const markup = "%3Cscript%3Ealert(1)%3C%2Fscript%3E";
    const refused = [
      "/address/" + markup + "/activity",
      "/address/activity?address=" + markup,
      "/address/" + address + "/activity?direction=" + markup,
      "/address/activity?address=" + encodeURIComponent(address) + "&direction=%3Cimg%20src=x%3E",
    ];
    for (const path of refused) {
      const answer = await get(api.url + path);
      assert.equal(answer.status, 400, path);
      assertJsonHeaders(answer, path);
      const text = answer.body.toString("utf8");
      assert.ok(!/script|img|alert/i.test(text), path + " -> " + text);
    }
  } finally {
    await api.close();
    store.close();
  }
});
