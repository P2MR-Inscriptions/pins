// A block hash the node does not know is a 404, not a server error.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";

const UNKNOWN = "ab".repeat(32);
const BROKEN = "cd".repeat(32);

test("/api/block/<hash> answers 404 when the node has no such block, and 500 on any other node error", async () => {
  const node = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      const call = JSON.parse(text) as { params: unknown[] };
      const code = call.params[0] === UNKNOWN ? -5 : -1;
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ result: null, error: { code, message: code === -5 ? "Block not found" : "internal" }, id: "x" }));
    });
  });
  await new Promise<void>((done) => node.listen(0, "127.0.0.1", done));
  const port = (node.address() as { port: number }).port;
  const script = `
    const { createExplorer } = await import(${JSON.stringify(resolve("server/index.ts"))});
    const { cache } = await import(${JSON.stringify(resolve("server/index-cache.ts"))});
    cache.previewReady = true;
    const server = createExplorer();
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const base = "http://127.0.0.1:" + server.address().port;
    const out = {};
    for (const hash of [${JSON.stringify(UNKNOWN)}, ${JSON.stringify(BROKEN)}]) {
      const response = await fetch(base + "/api/block/" + hash);
      out[hash] = { status: response.status, body: await response.json() };
    }
    server.close();
    console.log(JSON.stringify(out));`;
  const out = await new Promise<string>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
      env: { ...process.env, MANIFEST: "", QBIT_RPC_URL: `http://127.0.0.1:${port}/`, QBIT_RPC_USER: "user", QBIT_RPC_PASSWORD: "password", QBIT_RPC_COOKIE_FILE: "", QBIT_RPC_DATADIR: "", QBIT_CONF: "" },
    });
    let text = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("close", (code) => (code === 0 ? done(text) : fail(new Error(errors))));
  });
  node.close();
  const result = JSON.parse(out) as Record<string, { status: number; body: { error: string } }>;
  assert.equal(result[UNKNOWN].status, 404);
  assert.equal(result[UNKNOWN].body.error, "block not found");
  assert.equal(result[BROKEN].status, 500);
});
