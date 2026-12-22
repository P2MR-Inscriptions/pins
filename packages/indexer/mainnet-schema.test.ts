// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { isMainnetCollectionSchema } from "../inscriber/price.ts";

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

/** The indexer program with a login that is missing on purpose: a schema that passes the check stops there, before any RPC call. */
function indexer(...args: string[]): { status: number | null; out: string } {
  const dir = scratch("pins-schema-");
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "scripts/indexer-run.ts", "--db", join(dir, "index.sqlite"), "--rpc", "http://127.0.0.1:9/", ...args],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 },
  );
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

const MAINNET = ["--network", "mainnet", "--confirm-network", "mainnet"];

test("mainnet takes the two collection schemas of PINS-5 and no other", () => {
  assert.equal(isMainnetCollectionSchema("pins-collection/1"), true);
  assert.equal(isMainnetCollectionSchema("pins-collection/2"), true);
  for (const schema of ["pins-collection/3", "pins-collection/0", "pins-collection/10", "c/1", "", "PINS-COLLECTION/2"]) {
    assert.equal(isMainnetCollectionSchema(schema), false, schema);
  }
});

test("the indexer program accepts pins-collection/1 and pins-collection/2 on mainnet", () => {
  for (const schema of ["pins-collection/1", "pins-collection/2"]) {
    const run = indexer(...MAINNET, "--schema", schema);
    assert.notEqual(run.status, 0);
    assert.doesNotMatch(run.out, /refuses a rehearsal schema/, `${schema}: ${run.out}`);
    assert.match(run.out, /missing the RPC login/, `${schema}: the check passed and the next one ran`);
  }
});

test("the indexer program refuses any other schema on mainnet, and a rehearsal schema elsewhere is not refused", () => {
  for (const schema of ["pins-collection/3", "c/1"]) {
    const run = indexer(...MAINNET, "--schema", schema);
    assert.notEqual(run.status, 0);
    assert.match(run.out, /mainnet refuses a rehearsal schema/, schema);
  }
  const rehearsal = indexer("--network", "regtest", "--schema", "c/1");
  assert.doesNotMatch(rehearsal.out, /refuses a rehearsal schema/);
});

test("the --help of the indexer program says what the check does", () => {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/indexer-run.ts", "--help"], { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /--schema <name>\s+Collection schema\. Default pins-collection\/1\. Mainnet accepts it and pins-collection\/2 only\./);
});
