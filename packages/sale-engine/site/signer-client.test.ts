// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SignerRefusal, SignerUnavailable, signerClient } from "./signer-client.ts";

/** A fake signer on a Unix socket: answers each request line with `answer(request)`. */
async function fakeSigner(answer: (request: { method: string; params: unknown }) => string) {
  const dir = mkdtempSync(join(tmpdir(), "signer-client-"));
  const path = join(dir, "sale.sock");
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline >= 0) socket.write(answer(JSON.parse(buffer.slice(0, newline))));
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, close: () => new Promise<void>((resolve) => server.close(() => (rmSync(dir, { recursive: true, force: true }), resolve()))) };
}

test("the signer client sends one request and returns the answer; a refusal keeps its code; internal errors are 'unavailable'", async () => {
  const signer = await fakeSigner((request) => {
    if (request.method === "status") return `${JSON.stringify({ ok: true, result: { open: true } })}\n`;
    if (request.method === "template") return `${JSON.stringify({ ok: false, code: "sold-out", error: "Sold out." })}\n`;
    return `${JSON.stringify({ ok: false, code: "internal", error: "boom" })}\n`;
  });
  try {
    const call = signerClient(signer.path, 2_000);
    assert.deepEqual(await call("status"), { open: true });
    await assert.rejects(call("template", { q: 1 }), (e: unknown) => e instanceof SignerRefusal && e.code === "sold-out" && e.message === "Sold out.");
    await assert.rejects(call("feed"), SignerUnavailable);
  } finally {
    await signer.close();
  }
});

test("the signer client fails calmly: no socket set, nothing listening, no answer in time, an answer that is not JSON", async () => {
  await assert.rejects(signerClient(undefined)("status"), /PINS_SALE_SOCKET is not set/);
  await assert.rejects(signerClient(join(tmpdir(), "no-such-signer.sock"))("status"), /not reachable/);
  const silent = await fakeSigner(() => "");
  try {
    await assert.rejects(signerClient(silent.path, 200)("status"), /did not answer in time/);
  } finally {
    await silent.close();
  }
  const garbage = await fakeSigner(() => "not json\n");
  try {
    await assert.rejects(signerClient(garbage.path, 2_000)("status"), /not JSON/);
  } finally {
    await garbage.close();
  }
});
