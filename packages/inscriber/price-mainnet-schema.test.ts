// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { p2mrAddressFromPubkey, p2mrLeafHash, p2mrScriptPubKey, P2MR_LEAF_VERSION_V1 } from "@qbit-oss/protocol";
import { COMMANDS } from "./help.ts";
import { recoveryFor } from "./reveal.ts";

/** Every scratch folder of this file, removed when its tests are done. */
const scratchDirs: string[] = [];
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[]): { status: number | null; out: string } {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "packages/inscriber/cli.ts", ...args], { encoding: "utf8" });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

/** An offline `price --dry-run` on mainnet, with throwaway keys. Nothing is signed or broadcast. */
function price(schema: string | null): { status: number | null; out: string } {
  const issuer = Buffer.alloc(32, 7);
  const recovery = Buffer.alloc(32, 8);
  const dir = scratch("pins-price-mainnet-");
  const write = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const pub = write("pub.json", { issuerPublic: issuer.toString("hex"), recoveryPublic: recovery.toString("hex") });
  const utxo = write("utxo.json", { txid: "11".repeat(32), vout: 0, value: "50000000000", script: Buffer.from(p2mrScriptPubKey(p2mrLeafHash(P2MR_LEAF_VERSION_V1, recoveryFor(issuer)))).toString("hex") });
  const file = write("price.json", { price_bits: 1000, price_sources: ["Example source 1.00 USD"], price_time: "2026-01-01T00:00:00Z" });
  return cli([
    "price", "--pub", pub, "--price", file, "--genesis", `${"ab".repeat(32)}i0`, "--utxo", utxo, "--root", "cd".repeat(32),
    "--creator", p2mrAddressFromPubkey(issuer, "mainnet"), "--sale", p2mrAddressFromPubkey(recovery, "mainnet"), "--change", p2mrAddressFromPubkey(Buffer.alloc(32, 3), "mainnet"),
    "--fee-rate", "1", "--network", "mainnet", "--dry-run", ...(schema === null ? [] : ["--schema", schema]),
  ]);
}

test("price on mainnet takes no schema, pins-collection/1 or pins-collection/2, and writes the same price text for each", () => {
  for (const schema of [null, "pins-collection/1", "pins-collection/2"]) {
    const run = price(schema);
    assert.equal(run.status, 0, `${schema}: ${run.out}`);
    assert.match(run.out, /price schema pins-price\/1/, String(schema));
  }
});

test("price on mainnet refuses any other schema", () => {
  for (const schema of ["pins-collection/3", "c/1"]) {
    const run = price(schema);
    assert.notEqual(run.status, 0, schema);
    assert.match(run.out, /mainnet refuses a rehearsal schema/, schema);
  }
});

test("the help of price says which schemas mainnet accepts", () => {
  const option = COMMANDS.find((command) => command.name === "price")?.options.find((entry) => entry.flag === "--schema");
  assert.ok(option);
  assert.match(option.text, /mainnet accepts pins-collection\/1 and pins-collection\/2 only/);
});
