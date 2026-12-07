// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { minimumF1, minimumRefundFee, toHex, type SaleTerms, type Template } from "./committed.ts";
import { FEED_SCHEMA, appendEntry, extendReport, extendReportInPlace, canonicalJson, emptyFeed, entryHash, feedExtends, feedTemplateOf, feedTermsOf, templateOf, termsOf, validateFeed, type Feed } from "./feed.ts";

const p2mrScript = (): Uint8Array => Uint8Array.from([0x52, 0x20, ...randomBytes(32)]);
const sampleTerms = (): SaleTerms => ({ price_bits: 50_000n, v_U: 10_000n, R_v: p2mrScript(), K_hot: randomBytes(32), K_cold: randomBytes(32), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 144, M: 12, B: 3, E: 30 });

function sampleTemplate(terms: SaleTerms, q = 1): Template {
  const F_1 = minimumF1(terms, q);
  const fee = minimumRefundFee(terms, q, F_1);
  return { template_id: randomBytes(32), q, R_r: p2mrScript(), R_b: p2mrScript(), h_issue: 100, F_1, f_P: fee, f_F: fee, H_r: randomBytes(32) };
}

function sampleFeed(templates = 3): { feed: Feed; terms: SaleTerms } {
  const terms = sampleTerms();
  const feed = emptyFeed();
  appendEntry(feed, { kind: "terms", terms: feedTermsOf(terms, "regtest", randomBytes(32)) });
  for (let i = 0; i < templates; i += 1) appendEntry(feed, { kind: "template", template: feedTemplateOf(sampleTemplate(terms, 1 + (i % 3))) });
  return { feed, terms };
}
const roundTrip = (feed: Feed): unknown => JSON.parse(JSON.stringify(feed));

test("canonical JSON sorts members, writes no white space, and refuses floats and other values", () => {
  assert.equal(canonicalJson({ b: 1, a: [null, "x", { d: 2, c: 3 }] }), '{"a":[null,"x",{"c":3,"d":2}],"b":1}');
  assert.equal(canonicalJson("é\n\""), JSON.stringify("é\n\""));
  assert.throws(() => canonicalJson(1.5));
  assert.throws(() => canonicalJson(2 ** 60));
  assert.throws(() => canonicalJson(true));
  assert.throws(() => canonicalJson(undefined));
});

test("a feed written by appendEntry is valid after a JSON round trip, and its terms and templates read back", () => {
  const { feed, terms } = sampleFeed(5);
  const report = validateFeed(roundTrip(feed), { strict: true });
  assert.deepEqual(report.problems, []);
  assert.equal(report.length, 6);
  assert.equal(report.templates.size, 5);
  assert.equal(report.head, feed.entries[5].hash);
  const back = termsOf(report.terms!);
  assert.equal(toHex(back.K_hot), toHex(terms.K_hot));
  assert.equal(back.price_bits, terms.price_bits);
  const first = [...report.templates.values()][0];
  assert.equal(toHex(templateOf(first.template).template_id), first.template.template_id);
  assert.equal(feed.schema, FEED_SCHEMA);
});

test("every change to an entry breaks its hash or the chain", () => {
  const mutations: [string, (feed: any) => void][] = [
    ["a template value", (f) => (f.entries[2].template.F_1 = "999999")],
    ["a terms value", (f) => (f.entries[0].terms.price_bits = "1")],
    ["an entry removed", (f) => f.entries.splice(1, 1)],
    ["two entries swapped", (f) => ([f.entries[1], f.entries[2]] = [f.entries[2], f.entries[1]])],
    ["a recomputed hash without the chain", (f) => {
      f.entries[1].template.q = 2;
      f.entries[1].hash = entryHash(f.entries[1]);
    }],
    ["a stray member", (f) => (f.entries[1].note = "x")],
    ["a numeric amount", (f) => (f.entries[1].template.F_1 = 3871)],
    ["an unknown kind", (f) => (f.entries[1].kind = "listing")],
    ["a wrong schema", (f) => (f.schema = "pins-sale-feed/2")],
  ];
  for (const [name, mutate] of mutations) {
    const { feed } = sampleFeed(3);
    const copy = roundTrip(feed) as any;
    mutate(copy);
    assert.equal(validateFeed(copy).ok, false, name);
  }
});

test("terms must come first, satisfy §6.2.2, and carry the item script of their keys", () => {
  const { feed } = sampleFeed(1);
  const fix = (copy: any): void => {
    for (let i = 0; i < copy.entries.length; i += 1) {
      copy.entries[i].prev = i === 0 ? null : copy.entries[i - 1].hash;
      copy.entries[i].hash = entryHash(copy.entries[i]);
    }
  };
  const bad = (mutate: (copy: any) => void, why: string): void => {
    const copy = roundTrip(feed) as any;
    mutate(copy);
    fix(copy);
    assert.equal(validateFeed(copy).ok, false, why);
  };
  bad((c) => (c.entries[0].terms.S_item = toHex(p2mrScript())), "S_item of other keys");
  bad((c) => (c.entries[0].terms.N = 15), "d + 2B + M ≥ N");
  bad((c) => (c.entries[0].terms.PAD = "2854"), "PAD under dust");
  bad((c) => (c.entries[0].terms.procedure = 1), "procedure 1");
  bad((c) => c.entries.reverse(), "a template first");
  bad((c) => (c.entries[1].template.q = 22), "q over q_max");
  bad((c) => c.entries.push({ ...c.entries[1], seq: 2 }), "template_id used twice");
});

test("strict mode applies the fee rules of every template", () => {
  const { feed } = sampleFeed(1);
  const copy = roundTrip(feed) as any;
  copy.entries[1].template.F_1 = "1000";
  copy.entries[1].hash = entryHash(copy.entries[1]);
  assert.equal(validateFeed(copy).ok, true, "shape only");
  assert.equal(validateFeed(copy, { strict: true }).ok, false);
});

test("sale stopped is last, at most once, and nothing follows it", () => {
  const { feed, terms } = sampleFeed(2);
  appendEntry(feed, { kind: "sale stopped", height: 500 });
  const report = validateFeed(roundTrip(feed));
  assert.ok(report.ok);
  assert.equal(report.stopped?.height, 500);
  appendEntry(feed, { kind: "template", template: feedTemplateOf(sampleTemplate(terms)) });
  assert.ok(validateFeed(roundTrip(feed)).problems.some((problem) => problem.code === "after-stop"));
});

test("feedExtends accepts appends only", () => {
  const { feed, terms } = sampleFeed(2);
  const earlier = { length: feed.entries.length, head: feed.entries[feed.entries.length - 1].hash };
  appendEntry(feed, { kind: "template", template: feedTemplateOf(sampleTemplate(terms)) });
  assert.deepEqual(feedExtends(earlier, roundTrip(feed)), []);
  assert.deepEqual(feedExtends({ length: 0, head: null }, roundTrip(feed)), []);
  // A rewritten history: same length, every hash recomputed.
  const rebuilt = emptyFeed();
  for (const entry of feed.entries) {
    const { seq: _s, prev: _p, hash: _h, ...body } = entry as any;
    if (body.kind === "template") body.template = { ...body.template, h_issue: body.template.h_issue + 1 };
    appendEntry(rebuilt, body);
  }
  assert.ok(feedExtends(earlier, roundTrip(rebuilt)).some((problem) => problem.code === "rewritten"));
  const shorter = roundTrip(feed) as any;
  shorter.entries = shorter.entries.slice(0, 2);
  assert.ok(feedExtends(earlier, shorter).some((problem) => problem.code === "shrunk"));
});

test("the JSON Schema names the same members the validator requires", () => {
  const schema = JSON.parse(readFileSync(new URL("./feed.schema.json", import.meta.url), "utf8"));
  const { feed } = sampleFeed(1);
  assert.equal(schema.properties.schema.const, FEED_SCHEMA);
  assert.deepEqual([...schema.$defs.terms.required].sort(), Object.keys(feed.entries[0].kind === "terms" ? feed.entries[0].terms : {}).sort());
  const template = feed.entries[1].kind === "template" ? feed.entries[1].template : null;
  assert.deepEqual([...schema.$defs.templateEntry.properties.template.required].sort(), Object.keys(template!).sort());
  assert.equal(schema.$defs.stoppedEntry.properties.kind.const, "sale stopped");
});

test("extendReport checks one new entry exactly as validateFeed does, without reading the earlier entries", () => {
  const { feed: doc, terms } = sampleFeed(3);
  const report = validateFeed(doc, { strict: true });
  assert.ok(report.ok);
  const copy = (): Feed => ({ schema: doc.schema, entries: [...doc.entries] });
  // A new template: same verdict as a full validation.
  const next = copy();
  const entry = appendEntry(next, { kind: "template", template: feedTemplateOf(sampleTemplate(terms, 2)) });
  const extended = extendReport(report, entry, { strict: true });
  assert.deepEqual({ ok: extended.ok, length: extended.length, head: extended.head }, { ok: true, length: 5, head: entry.hash });
  assert.equal(extended.templates.size, 4);
  assert.equal(report.templates.size, 3, "the earlier report is not changed");
  const full = validateFeed(next, { strict: true });
  assert.deepEqual({ ok: full.ok, length: full.length, head: full.head }, { ok: extended.ok, length: extended.length, head: extended.head });
  // A repeated template_id, a wrong prev, a wrong seq, a hash that is not the content's: refused.
  const repeat = appendEntry(copy(), { kind: "template", template: (doc.entries[1] as unknown as { template: never }).template });
  assert.equal(extendReport(report, repeat).ok, false);
  // A refused entry leaves a consistent report: the earlier length, head and templates.
  const refused = extendReport(report, { ...entry, prev: "00".repeat(32) });
  assert.deepEqual({ ok: refused.ok, length: refused.length, head: refused.head, size: refused.templates.size }, { ok: false, length: 4, head: report.head, size: 3 });
  assert.equal(extendReport(report, { ...entry, prev: "00".repeat(32) }).ok, false);
  assert.equal(extendReport(report, { ...entry, seq: 9 }).ok, false);
  assert.equal(extendReport(report, { ...entry, kind: "sale stopped", height: 1 }).ok, false);
  // Nothing after a stop.
  const stopped = extendReport(report, appendEntry(copy(), { kind: "sale stopped", height: 7 }));
  assert.ok(stopped.ok && stopped.stopped);
  const late = { schema: doc.schema, entries: [...doc.entries, { seq: 4, prev: stopped.head, hash: "", kind: "sale stopped", height: 8 }] } as unknown as Feed;
  late.entries.pop();
  const after = appendEntry(late as Feed, { kind: "template", template: feedTemplateOf(sampleTemplate(terms, 1)) });
  assert.equal(extendReport(stopped, after).ok, false);
});

test("extendReportInPlace applies a valid entry to the report itself, with the verdict of extendReport, and leaves it unchanged on a problem", () => {
  const { feed: doc, terms } = sampleFeed(3);
  const report = validateFeed(doc, { strict: true });
  const templates = report.templates;
  const entry = appendEntry(doc, { kind: "template", template: feedTemplateOf(sampleTemplate(terms, 2)) });
  const before = { length: report.length, head: report.head, size: report.templates.size };
  // Problems first: nothing changes.
  for (const bad of [{ ...entry, prev: "00".repeat(32) }, { ...entry, seq: 9 }, appendEntry({ schema: doc.schema, entries: doc.entries.slice(0, 4) }, { kind: "template", template: (doc.entries[1] as unknown as { template: never }).template })]) {
    assert.ok(extendReportInPlace(report, bad, { strict: true }).length > 0);
    assert.deepEqual({ length: report.length, head: report.head, size: report.templates.size }, before);
  }
  assert.deepEqual(extendReportInPlace(report, entry, { strict: true }), []);
  assert.equal(report.templates, templates, "the same map, not a copy");
  const full = validateFeed(doc, { strict: true });
  assert.deepEqual({ length: report.length, head: report.head, size: report.templates.size }, { length: full.length, head: full.head, size: full.templates.size });
  // The same entry again is refused, as extendReport refuses it.
  assert.ok(extendReportInPlace(report, entry).length > 0);
  // A stop, then nothing more.
  const stop = appendEntry(doc, { kind: "sale stopped", height: 9 });
  assert.deepEqual(extendReportInPlace(report, stop), []);
  assert.equal(report.stopped?.height, 9);
  const late = appendEntry(doc, { kind: "template", template: feedTemplateOf(sampleTemplate(terms, 1)) });
  assert.ok(extendReportInPlace(report, late).length > 0);
  assert.equal(report.length, 6);
});
