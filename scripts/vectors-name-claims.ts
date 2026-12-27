// SPDX-License-Identifier: Apache-2.0

/**
 * Chain vectors for first-come, first-served collection names (PINS-5 section 13), written to
 * docs/specs/vectors/regtest/name-claims.json by scripts/vectors.ts.
 *
 * Each case is a list of steps on one store: connect a block, disconnect the tip, or hold a transaction that is only
 * in the mempool. Blocks are written in the format of chain.json. After the steps, "expected" is the registry of the
 * active chain: every valid genesis at or after the activation height, in chain order, with its name status, and the
 * place of the P2MR Inscription. The values are computed by the reference indexer.
 */
import { buildEnvelope, contentTypeField, metadataField, revealLeaf } from "../packages/inscriber/script.ts";
import { registryOf, statusOf, NAME_ACTIVATION_HEIGHT } from "../packages/indexer/names.ts";
import { Store } from "../packages/indexer/store.ts";
import { KEY, T, block, cbor, genesisTx, multiGenesisTx, type GenesisOptions } from "../packages/indexer/names-fixture.ts";
import type { ChainBlock, ChainTx } from "../packages/indexer/pins.ts";

type Json = Record<string, unknown>;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const owner = (fill: number): Uint8Array => Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(fill));
const OP_RETURN = Uint8Array.of(0x6a, 0x04, 0x62, 0x75, 0x72, 0x6e);

function blockJson(chain: ChainBlock): Json {
  return {
    height: chain.height,
    hash: chain.hash,
    subsidy: String(chain.subsidy),
    txs: chain.txs.map((tx) => ({
      txid: tx.txid,
      inputs: tx.inputs.map((input) => input.coinbase
        ? { coinbase: true }
        : {
            prevout: (input.prevTxid as string) + ":" + String(input.prevVout),
            value: String(input.value),
            ...(input.leafScript ? { leaf_script_hex: hex(input.leafScript) } : {}),
          }),
      outputs: tx.outputs.map((o) => ({ value: String(o.value), script_hex: hex(o.script) })),
    })),
  };
}

function txJson(tx: ChainTx): Json {
  return (blockJson({ height: 0, hash: "", subsidy: 0n, txs: [tx] }).txs as Json[])[0];
}

/** A plain spend of one output. */
function spendTx(label: string, from: string, vout: number, value: bigint, outputs: { value: bigint; script: Uint8Array }[]): ChainTx {
  return { txid: T(label), inputs: [{ prevTxid: from, prevVout: vout, value }], outputs };
}

/** A closing P2MR Inscription (PINS-5 section 7): field 5 { schema: "pins-close/1", root, count }, signed by the issuer. */
function closeTx(label: string): ChainTx {
  const metadata = cbor({ map: [["schema", "pins-close/1"], ["root", { bytes: Buffer.from("ab".repeat(32), "hex") }], ["count", 10]] });
  const envelope = buildEnvelope([contentTypeField("application/json"), metadataField(metadata)], new TextEncoder().encode("close\n"));
  return {
    txid: T(label),
    inputs: [{ prevTxid: T("funding " + label), prevVout: 0, value: 10_000n, leafScript: revealLeaf(KEY, [envelope]) }],
    outputs: [{ value: 10_000n, script: owner(6) }],
  };
}

/** A genesis revealed by an input of zero value, with no later input value: it is numbered but unbound (PINS-3). */
function unboundGenesisTx(label: string, name: string): ChainTx {
  const tx = genesisTx(label, { name });
  return { ...tx, inputs: tx.inputs.map((input) => ({ ...input, value: 0n })), outputs: [{ value: 0n, script: owner(4) }] };
}

type Step = { connect: string } | { disconnect: true } | { mempool: string };

type Case = {
  name: string;
  network?: "regtest" | "mainnet";
  steps: Step[];
  blocks: Record<string, ChainBlock>;
  mempool?: Record<string, ChainTx>;
};

function registryJson(store: Store): Json {
  const registry = registryOf(store);
  const places = new Map(store.selectInscriptions({}).map((item) => [item.id, item.location.state]));
  return {
    tip: registry.tip,
    geneses: registry.geneses.map((g) => ({
      genesisId: g.genesisId,
      name: g.name,
      schema: g.schema,
      key: g.key,
      status: statusOf(registry, g),
      height: g.height,
      txIndex: g.txIndex,
      inscriptionIndex: g.inscriptionIndex,
      location: places.get(g.genesisId) ?? null,
    })),
    firstClaimants: registry.firstClaimants.map((g) => g.genesisId),
  };
}

function runCase(c: Case): Json {
  const store = new Store(":memory:", c.network ? { network: c.network } : {});
  try {
    for (const step of c.steps) {
      if ("connect" in step) store.commit(c.blocks[step.connect]);
      else if ("disconnect" in step) store.disconnect();
    }
    return registryJson(store);
  } finally {
    store.close();
  }
}

const g = (label: string, name: string, options: GenesisOptions = {}): ChainTx => genesisTx(label, { ...options, name });

function cases(): Case[] {
  const list: Case[] = [];
  const add = (c: Case) => list.push(c);

  add({
    name: "first claimant wins; a later genesis stays valid",
    blocks: { b1: block(1, "a", [g("fc1", "Flatbits")]), b2: block(2, "a", [g("fc2", "FLAT BITS", { v2: true })]) },
    steps: [{ connect: "b1" }, { connect: "b2" }],
  });
  add({
    name: "same block, lower transaction position wins, even when the txid order is the opposite",
    blocks: { b1: block(1, "a", [g("zz-first-in-block", "Same"), g("aa-second", "same")]) },
    steps: [{ connect: "b1" }],
  });
  add({
    name: "same transaction, lower envelope index wins",
    blocks: { b1: block(1, "a", [multiGenesisTx("two", [{ name: "Twin" }, { name: "twin" }])]) },
    steps: [{ connect: "b1" }],
  });
  add({
    name: "same block, one claimant in each schema: one shared name space",
    blocks: { b1: block(1, "a", [g("s1", "Shared"), g("s2", "shared", { v2: true })]) },
    steps: [{ connect: "b1" }],
  });
  {
    const blocks = {
      a1: block(1, "a", [g("r1", "Race")]), a2: block(2, "a", [g("r2", "race")]), a3: block(3, "a", [g("r3", "RACE")]),
      b1: block(1, "b", [g("r2", "race")]), b2: block(2, "b", [g("r3", "RACE")]),
    };
    add({
      name: "three claimants, the first removed by a reorg: the second becomes the first claimant, not the latest",
      blocks,
      steps: [{ connect: "a1" }, { connect: "a2" }, { connect: "a3" }, { disconnect: true }, { disconnect: true }, { disconnect: true }, { connect: "b1" }, { connect: "b2" }],
    });
    add({
      name: "first claimant removed by a reorg, then restored",
      blocks,
      steps: [{ connect: "a1" }, { connect: "a2" }, { disconnect: true }, { disconnect: true }, { connect: "a1" }, { connect: "a2" }],
    });
  }
  add({
    name: "a reorg that changes the order inside a block",
    blocks: { a1: block(1, "a", [g("x", "Order"), g("y", "order")]), b1: block(1, "b", [g("y", "order"), g("x", "Order")]) },
    steps: [{ connect: "a1" }, { disconnect: true }, { connect: "b1" }],
  });
  add({
    name: "a reorg that adds an earlier claimant",
    blocks: { a1: block(1, "a", [g("e2", "early2")]), b1: block(1, "b", [g("e1", "Early2")]), b2: block(2, "b", [g("e2", "early2")]) },
    steps: [{ connect: "a1" }, { disconnect: true }, { connect: "b1" }, { connect: "b2" }],
  });
  {
    const moved = spendTx("move", T("orig-move"), 0, 10_000n, [{ value: 10_000n, script: owner(5) }]);
    add({
      name: "a genesis created and moved in one block, that block dropped by a reorg: the next claimant is first",
      blocks: {
        a1: block(1, "a", [g("orig-move", "Moved"), moved]),
        a2: block(2, "a", [g("later-move", "moved")]),
        b1: block(1, "b", [g("later-move", "moved")]),
      },
      steps: [{ connect: "a1" }, { connect: "a2" }, { disconnect: true }, { disconnect: true }, { connect: "b1" }],
    });
  }
  add({
    name: "a genesis only in the mempool: no claim",
    blocks: { b1: block(1, "a", [g("m1", "Pool")]) },
    mempool: { unconfirmed: g("m2", "pool") },
    steps: [{ connect: "b1" }, { mempool: "unconfirmed" }],
  });
  add({
    name: "a name of only White_Space is unkeyed and claims nothing",
    blocks: { b1: block(1, "a", [g("u1", " \u00a0 "), g("u2", "Keyed")]) },
    steps: [{ connect: "b1" }],
  });
  add({
    name: "closed, burned, lost, unbound and transferred geneses keep their name status",
    blocks: {
      b1: block(1, "a", [g("c-closed", "Closed"), g("c-burned", "Burned"), g("c-lost", "Lost"), unboundGenesisTx("c-unbound", "Unbound"), g("c-moved", "Moved2")]),
      b2: block(2, "a", [
        closeTx("c-close"),
        spendTx("c-burn", T("c-burned"), 0, 10_000n, [{ value: 10_000n, script: OP_RETURN }]),
        spendTx("c-fee", T("c-lost"), 0, 10_000n, []),
        spendTx("c-transfer", T("c-moved"), 0, 10_000n, [{ value: 10_000n, script: owner(8) }]),
      ]),
      b3: block(3, "a", [g("c-closed2", "closed"), g("c-burned2", "burned"), g("c-lost2", "lost"), g("c-unbound2", "unbound"), g("c-moved2", "moved2")]),
    },
    steps: [{ connect: "b1" }, { connect: "b2" }, { connect: "b3" }],
  });
  add({
    name: "a genesis without items claims its name; the same issuer twice with the same name has no exception",
    blocks: { b1: block(1, "a", [g("i1", "Twice"), g("i2", "twice")]) },
    steps: [{ connect: "b1" }],
  });
  add({
    name: "mainnet: a genesis below the activation height 161,948 is not a claimant",
    network: "mainnet",
    blocks: {
      b1: block(161947, "a", [g("mn-before", "Flatbits")]),
      b2: block(161948, "a", [g("mn-at", "flatbits")]),
    },
    steps: [{ connect: "b1" }, { connect: "b2" }],
  });
  add({
    name: "validity: refused geneses never claim a name",
    blocks: {
      b1: block(1, "a", [
        g("v-ct", "Valid", { contentType: "application/json;charset=utf-8" }),
        g("v-leaf", "Valid", { extraLeaf: Uint8Array.of(0x75, 0x51) }),
        g("v-opaque", "Valid", { opaque: true }),
        g("v-empty", ""),
        g("v-ok", "Valid"),
      ]),
    },
    steps: [{ connect: "b1" }],
  });
  add({
    name: "a very long name with a long run of combining marks in descending class order",
    blocks: { b1: block(1, "a", [g("long", "a" + "\u0300".repeat(2000) + "\u0316".repeat(2000)), g("long2", "a" + "\u0316".repeat(2000) + "\u0300".repeat(2000))]) },
    steps: [{ connect: "b1" }],
  });
  {
    const blocks: Record<string, ChainBlock> = {};
    const steps: Step[] = [];
    for (let b = 0; b < 10; b += 1) {
      const txs = Array.from({ length: 100 }, (_, i) => g("many-" + (b * 100 + i), (b * 100 + i) % 2 === 0 ? "Thousand" : "thousand"));
      const label = "b" + (b + 1);
      blocks[label] = block(b + 1, "a", txs);
      steps.push({ connect: label });
    }
    add({ name: "1,000 geneses with one name: the first is the first claimant, 999 are later", blocks, steps });
  }
  return list;
}

export function nameClaimsVectors(): Json {
  const out = cases().map((c) => {
    const expected = runCase(c);
    return {
      name: c.name,
      network: c.network ?? "regtest",
      activationHeight: NAME_ACTIVATION_HEIGHT[c.network ?? "regtest"],
      blocks: Object.fromEntries(Object.entries(c.blocks).map(([label, b]) => [label, blockJson(b)])),
      ...(c.mempool ? { mempool: Object.fromEntries(Object.entries(c.mempool).map(([label, tx]) => [label, txJson(tx)])) } : {}),
      steps: c.steps,
      expected,
    };
  });
  return {
    rule: "pins-name-fcfs/1",
    keyVersion: "pins-name-key/1",
    spec: "PINS-5 section 13",
    description: "Chain vectors for first-come, first-served collection names. Each case runs its steps on one store of the given network: connect a block of blocks, disconnect the tip, or hold a transaction that is only in the mempool (never connected). Blocks use the format of chain.json. After the steps, expected is the registry of the active chain: every valid genesis at or after the activation height, in chain order, with its name status (first, later or unkeyed; key null when unkeyed) and the place of its P2MR Inscription. packages/indexer/names.test.ts runs every case.",
    cases: out,
  };
}
