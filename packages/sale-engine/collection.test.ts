// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectionConfig, collectionProblems, DEFAULT_SALE_PARAMETERS, loadParameters, parameterProblems, SAFETY_FLOORS } from "./collection.ts";

const base = { itemName: "Example Items", orderDigestTag: "example-items/sale-order/1" };

test("collection config: the defaults fill missing parameters and meet every safety floor", () => {
  const config = collectionConfig(base);
  assert.deepEqual(config.parameters, DEFAULT_SALE_PARAMETERS);
  assert.deepEqual(collectionConfig({ ...base, parameters: { N: 2_000 } }).parameters, { ...DEFAULT_SALE_PARAMETERS, N: 2_000 });
  for (const [key, floor] of Object.entries(SAFETY_FLOORS)) assert.ok((DEFAULT_SALE_PARAMETERS as Record<string, unknown>)[key] as number >= floor, key);
});

test("collection config: unknown keys are refused, including names Object.prototype has", () => {
  assert.match(collectionProblems({ ...base, extra: 1 }).join(), /unknown setting "extra"/);
  for (const text of ['{"toString":1}', '{"constructor":5}', '{"__proto__":{"N":1}}', '{"hasOwnProperty":1}']) {
    const parsed = JSON.parse(text) as unknown;
    const problems = collectionProblems({ ...base, parameters: parsed });
    assert.match(problems.join(), /unknown parameter/, text);
    assert.throws(() => collectionConfig({ ...base, parameters: parsed }), /unknown parameter/, text);
  }
  assert.match(collectionProblems(JSON.parse(`{"__proto__":{"itemName":"x"},"itemName":"A","orderDigestTag":"a/b"}`)).join(), /unknown setting "__proto__"/);
  assert.equal(({} as Record<string, unknown>).N, undefined, "Object.prototype is untouched");
});

test("collection config: itemName is printable and short; the digest tag has a shape and a length bound", () => {
  for (const name of ["", " ", "a\nb", "a\u202eb", "a\u0000b", "x".repeat(65), 5]) assert.match(collectionProblems({ ...base, itemName: name }).join(), /itemName/, JSON.stringify(name));
  assert.deepEqual(collectionProblems({ ...base, itemName: "Pixel Cats #1 – série" }), []);
  for (const tag of ["Upper/case/1", "one-part", "a/b/c/d/e", "/a/b", `${"a".repeat(127)}/b`, "a b/c"]) assert.match(collectionProblems({ ...base, orderDigestTag: tag }).join(), /orderDigestTag/, tag);
  assert.deepEqual(collectionProblems({ ...base, orderDigestTag: "a.b_c-d/item-order/9" }), []);
});

test("parameters: the format ranges and the safety floors are refused below; E < N; q_max <= cap", () => {
  const weak = { d: 1, M: 1, B: 1, E: 1, N: 5 };
  const problems = parameterProblems(weak);
  for (const key of ["d", "M", "B", "E", "N"]) assert.match(problems.join("\n"), new RegExp(`^${key} is \\d+, below its safety floor`, "m"), key);
  assert.match(parameterProblems({ PAD: 2_000 }).join(), /PAD is 2000, below its safety floor of 2855/);
  assert.match(parameterProblems({ E: 200, N: 150 }).join(), /E must be smaller than N/);
  assert.match(parameterProblems({ q_max: 30, cap: 21 }).join(), /q_max must not be larger than cap/);
  assert.match(parameterProblems({ d: 0 }).join(), /d must be an integer of 1 to 65,535/);
  assert.match(parameterProblems({ N: "1440" }).join(), /N must be an integer/);
  // The values a reviewed sale uses pass: N 1440, B 30, E 30, d 2, M 12, PAD 3000, q_max 21, cap 21.
  assert.deepEqual(parameterProblems({ PAD: 3_000, d: 2, N: 1_440, M: 12, B: 30, E: 30, q_max: 21, cap: 21 }), []);
  assert.deepEqual(parameterProblems({ ...SAFETY_FLOORS, E: 6, q_max: 1, cap: 1 }), []);
});

test("parameters: cap null needs a stated reason", () => {
  assert.match(collectionProblems({ ...base, parameters: { cap: null } }).join(), /cap is null.*uncappedReason/);
  assert.deepEqual(collectionProblems({ ...base, parameters: { cap: null }, uncappedReason: "one item per wallet is enforced by the allow list" }), []);
  assert.equal(collectionConfig({ ...base, parameters: { cap: null }, uncappedReason: "reason" }).parameters.cap, null);
  assert.match(collectionProblems({ ...base, uncappedReason: "x\ny" }).join(), /uncappedReason/);
});

test("--params files are checked like a collection config's parameters, with a readable error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "params-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
  assert.deepEqual(loadParameters(write("ok.json", '{"N":2000}')), { ...DEFAULT_SALE_PARAMETERS, N: 2_000 });
  assert.throws(() => loadParameters(write("junk.json", "not json")), /junk\.json: .*JSON/);
  assert.throws(() => loadParameters(write("weak.json", '{"d":1,"N":5}')), /weak\.json: the parameters are not valid: .*d is 1, below its safety floor/);
  assert.throws(() => loadParameters(write("proto.json", '{"__proto__":{"N":1}}')), /unknown parameter "__proto__"/);
  assert.throws(() => loadParameters(write("cap.json", '{"cap":null}')), /cap is null/);
  assert.throws(() => loadParameters(write("str.json", '{"PAD":"3000"}')), /PAD must be a whole number/);
});
