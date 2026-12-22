// SPDX-License-Identifier: Apache-2.0

/**
 * Test temp-dir check. A test that makes a folder in the system temp directory must remove it, or a full run
 * fills the disk with folders and inodes. This script runs the test suite with TMPDIR (and TMP, TEMP) pointing at a
 * new, empty folder of its own and fails if anything is left in that folder when the run ends.
 *
 *   node scripts/check-test-tmp.mjs              the tests of the repository root
 *   node scripts/check-test-tmp.mjs --explorer   the tests of explorer/ as well
 *
 * Why this way: every temp folder a test makes through os.tmpdir() lands in the folder this script owns, so the
 * check is exact (a leftover is a name, not a guess), needs no timing and no clock, and cannot see another
 * process's files in the shared /tmp. The folder is removed at the end, whatever the result.
 * Exit code: 0 when the tests pass and nothing is left, 1 otherwise.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suites = [{ name: "repository root", cwd: root, pattern: "packages/**/*.test.ts" }];
if (process.argv.includes("--explorer")) suites.push({ name: "explorer", cwd: join(root, "explorer"), pattern: "test/*.test.ts" });

const scratch = mkdtempSync(join(tmpdir(), "pins-test-tmp-check-"));
let failed = false;
try {
  for (const suite of suites) {
    const env = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch };
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--test", suite.pattern], { cwd: suite.cwd, env, encoding: "utf8", maxBuffer: 1 << 30 });
    const tests = /^(?:# |ℹ )tests (\d+)$/m.exec(run.stdout ?? "")?.[1] ?? "?";
    const left = readdirSync(scratch);
    console.log(`${suite.name}: tests ${tests}, exit ${run.status}, left in the temp folder: ${left.length}`);
    if (run.status !== 0) {
      failed = true;
      console.log(`FAIL the tests of the ${suite.name} did not pass; the end of their output:\n${(run.stdout ?? "").slice(-3000)}${(run.stderr ?? "").slice(-1000)}`);
    }
    if (left.length > 0) {
      failed = true;
      console.log(`FAIL ${left.length} entries are left in the temp folder, for example:\n  ${left.slice(0, 20).join("\n  ")}`);
      for (const name of left) rmSync(join(scratch, name), { recursive: true, force: true });
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failed ? "FAIL" : "OK: the tests leave nothing in the temp folder");
process.exit(failed ? 1 : 0);
