// SPDX-License-Identifier: Apache-2.0

/**
 * Inscriber CLI. `broadcast`, `preflight` and `utxo` talk to a node through `--rpc`. `plan`, `sign`, `assign`,
 * `address`, `keygen`, `price`, `root`, `unsold-address`, `sale-reveal`, `unsold-transfer` and `close` are offline
 * and refuse a node URL where they would otherwise use it.
 * The default network is regtest. `plan`, `sign` and `preflight` take `--single` for one stand-alone
 * P2MR Inscription (a body file and its content type) instead of a collection. `root`, `plan`, `sign` and
 * `preflight` take `--dir` for a `pins-collection/2` collection: a folder of files of any type (collection-v2.ts).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { init } from "@qbit-oss/pqc";
import { httpRpc } from "../indexer/follow.ts";
import { rpcAuthFromFlags } from "../indexer/rpc.ts";
import { fundingAddress } from "./address.ts";
import { assertMarkerForNetwork, parseMarker } from "./marker.ts";
import { isMainnetCollectionSchema, LAUNCH_COLLECTION_SCHEMA, LAUNCH_PRICE_SCHEMA, priceBody, priceSchemaFor } from "./price.ts";
import { broadcastPlan } from "./broadcast.ts";
import { findFunding, FUNDING_CONFIRMATIONS } from "./funding.ts";
import { addressChecks, encodeGenesisField, encodePriceField, feeRateCheck, formatReport, genesisChecks, genesisFieldFromLeaf, parsePrice, pricePlanField, priceSigningChecks, quotaChecks, reserveReproductionChecks, reportOk, rootCheck, signedBodyChecks, weightChecks } from "./preflight.ts";
import { createKeyfile, openKeyfile, readPassphrase, writeKeyfile, zeroSecrets } from "./keyfile.ts";
import { assertBroadcastNetwork, parseNetwork, rpcChainName } from "./network.ts";
import { buildPlan, type MintPlan } from "./plan.ts";
import { assertSingleFlags } from "./single.ts";
import { signPlan } from "./sign.ts";
import { broadcastPlanDir, readPlanDir } from "./plan-dir.ts";
import { assertReserveSize, assertRoot, holderFlag, merkleRoot, leafPreimage } from "./verify.ts";
import { commandText, isCommand, overviewText } from "./help.ts";
import { isRecordKind } from "./records.ts";
import { loadCanonical } from "../../scripts/canonical-batch.ts";
import { flags, text } from "./cli-args.ts";
import { runCollectionV2 } from "./cli-dir.ts";
import { fundingRows, nodeRows, preflightSingle } from "./cli-preflight.ts";
import { assertNoSaleAssignment, attributesOf, batchSizeOf, planContent, readProfile, saleSecretOf, shapeOf, type CollectionProfile } from "./cli-profile.ts";
import { preflightRecord, runRecord } from "./cli-record.ts";
import { runSingle } from "./cli-single.ts";
import { summary } from "./cli-summary.ts";
import { runUnsoldTransfer } from "./cli-unsold.ts";

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(isCommand(rest[0]) ? commandText(rest[0]) : overviewText());
    return;
  }
  if (isCommand(command) && (rest.includes("--help") || rest.includes("-h"))) {
    process.stdout.write(commandText(command));
    return;
  }
  const flag = flags(rest);
  if (command === "sign" || command === "keygen" || command === "assign" || command === "address" || command === "price" || command === "root" || isRecordKind(command) || command === "unsold-transfer") {
    if (flag.rpc || flag["rpc-user"] || flag["rpc-password"] || flag["rpc-cookie-file"] || flag["rpc-datadir"] || flag["rpc-allow-insecure-http"]) throw new Error("this step is offline and refuses an RPC URL");
  }
  const single = assertSingleFlags(command, flag);
  if (single && command !== "preflight") {
    await runSingle(command as "plan" | "sign", flag);
    return;
  }
  if (flag.dir !== undefined) {
    await runCollectionV2(command, flag);
    return;
  }
  if (isRecordKind(command)) {
    await runRecord(command, flag);
    return;
  }
  if (command === "unsold-transfer") {
    runUnsoldTransfer(flag);
    return;
  }
  if (command === "preflight" && flag.record !== undefined) {
    await preflightRecord(flag);
    return;
  }
  if (command === "address") {
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string };
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
    const address = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
    process.stdout.write(`${network} funding address ${address}\nSend QBT to this address in one payment. The wallet cannot spend it. Do not use it as Reserve, Sale, Change, or Revenue.\n`);
    return;
  }
  if (command === "root") {
    const profile = await readProfile(flag, false);
    const supply = profile ? shapeOf(profile).supply : Number(text(flag, "supply"));
    if (!Number.isInteger(supply) || supply < 1) throw new Error("--supply must be a positive whole number, the number of items in the zip");
    const canonical = await loadCanonical(text(flag, "zip"), { supply });
    const root = merkleRoot(canonical.items.map((item, index) => leafPreimage(index + 1, item.body, item.metadata ?? new Uint8Array())));
    process.stdout.write(`merkle root ${root}\nitems ${supply}\n`);
    if (profile) {
      assertRoot(root, profile.root);
      process.stdout.write("The collection profile has this root.\n");
    } else {
      process.stdout.write("Put this value in the profile's root.\n");
    }
    return;
  }
  if (command === "utxo") {
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string };
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
    const address = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
    const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
    const info = await rpc.call<{ chain: string }>("getblockchaininfo");
    if (info.chain !== rpcChainName(network)) throw new Error(`the node is on chain ${info.chain}, not ${network}`);
    const found = await findFunding(rpc, address, network, typeof flag.txid === "string" ? flag.txid : undefined);
    process.stdout.write(`${network} funding address ${address}\nfunding output ${found.file.txid}:${found.file.vout}, ${found.file.value} bits, ${found.confirmations} confirmations\n`);
    if (found.confirmations < FUNDING_CONFIRMATIONS) process.stdout.write(`preflight wants ${FUNDING_CONFIRMATIONS} confirmations. Wait for them before broadcast.\n`);
    if (flag["dry-run"]) return;
    writeFileSync(text(flag, "out"), `${JSON.stringify(found.file)}\n`);
    process.stdout.write("Wrote the funding file. plan, sign and preflight read it with --utxo.\n");
    return;
  }
  if (command === "keygen") {
    await init();
    const passphrase = await readPassphrase("Keyfile passphrase: ");
    try {
      const created = createKeyfile(passphrase, undefined, flag["no-sale"] !== true);
      writeKeyfile(text(flag, "out"), created.body, { issuerPublic: created.secrets.issuerPublic, recoveryPublic: created.secrets.recoveryPublic });
      zeroSecrets(created.secrets);
      process.stdout.write("Wrote the encrypted keyfile and a public JSON file.\nKeep two encrypted copies in two places. Do not store the passphrase with them.\nRun the address command with the public JSON file to get the funding address.\n");
      if (flag["no-sale"] === true) process.stdout.write("This keyfile has no sale secret. Use it only for a collection that declares no sale.\n");
    } finally {
      passphrase.fill(0);
    }
    return;
  }
  if (command === "assign" || command === "plan" || command === "sign") {
    const profile = command === "sign" ? await readProfile(flag, false) : await readProfile(flag, true);
    // A rehearsal sign passes --assignment and no collection profile. It must
    // not need the collection zip. Every other path recomputes the root.
    // A plan that inscribes only a price has no item and no reserve. It is signed without the zip.
    const earlyPlan = command === "sign" && typeof flag.plan === "string" ? JSON.parse(readFileSync(flag.plan, "utf8")) as MintPlan : null;
    const priceField = profile && earlyPlan ? pricePlanField(earlyPlan) : null;
    const signWithoutZip = command === "sign" && (priceField !== null || (!profile && typeof flag.assignment === "string"));
    // `plan` splits the items into reveals of the declared size, and `sign` rebuilds them the same way.
    // Ask for the size before the zip is read.
    const batchSize = (command === "plan" || (command === "sign" && !signWithoutZip && profile)) ? batchSizeOf(profile as CollectionProfile) : 0;
    const canonical = signWithoutZip ? null : await loadCanonical(text(flag, "zip"), shapeOf(profile));
    const root = canonical
      ? merkleRoot(canonical.items.map((item, index) => leafPreimage(index + 1, item.body, item.metadata ?? new Uint8Array())))
      : "";
    if (profile && canonical) assertRoot(root, profile.root);
    if (command === "assign") {
      if (!canonical) throw new Error("missing --zip");
      if (profile && !profile.sale) {
        // No sale: nothing to draw and nothing to commit to, so no keyfile is read.
        if (flag.key !== undefined) throw new Error("the collection profile declares no sale, so assign takes no --key");
        writeFileSync(text(flag, "out"), `${JSON.stringify({ reserve: [], sale: [] }, null, 2)}\n`);
        process.stdout.write("The collection declares no sale. Wrote an empty assignment: no reserve, no sale ids, no sale commitment.\n");
        return;
      }
      await init();
      const passphrase = await readPassphrase("Keyfile passphrase: ");
      const secrets = openKeyfile(text(flag, "key"), passphrase);
      passphrase.fill(0);
      try {
        const reserveSpecifier = "../protocol/reserve.mjs";
        const reserve = await import(reserveSpecifier) as { selectReserve: (pieces: { id: number; attributes: { trait_type: string; value: string }[] }[], seed: Buffer, options: { groups: CollectionProfile["reserveGroups"]; extra: number }) => { reserve: number[]; sale: number[] } };
        const pieces = [];
        for (let i = 0; i < canonical.items.length; i += 1) {
          pieces.push({ id: i + 1, attributes: await attributesOf(canonical.items[i].metadata ?? new Uint8Array()) });
        }
        if (!profile) throw new Error("missing --collection");
        const saleSecret = saleSecretOf(secrets);
        const selected = reserve.selectReserve(pieces, Buffer.from(saleSecret), { groups: profile.reserveGroups, extra: profile.reserveExtra });
        const saleCommitment = createHash("sha256").update(saleSecret).digest("hex");
        writeFileSync(text(flag, "out"), `${JSON.stringify({ reserve: selected.reserve, sale: selected.sale, saleCommitment }, null, 2)}\n`);
        process.stdout.write(`Wrote ${selected.reserve.length} reserve ids and ${selected.sale.length} sale ids.\nWrote the sale commitment. The secret was not written.\n`);
      } finally {
        zeroSecrets(secrets);
      }
      return;
    }
    if (command === "plan") {
      if (!canonical) throw new Error("missing --zip");
      const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic: string };
      const assignment = JSON.parse(readFileSync(text(flag, "assignment"), "utf8")) as { reserve: number[]; saleCommitment?: string };
      const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid: string; vout: number; value: string; script: string };
      const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
      const marker = parseMarker(typeof flag.marker === "string" ? flag.marker : undefined);
      assertMarkerForNetwork(marker, network);
      const noSale = Boolean(profile && !profile.sale);
      if (noSale) {
        if (flag.sale !== undefined) throw new Error("the collection profile declares no sale, so plan takes no --sale");
        assertNoSaleAssignment(assignment);
      } else if (profile) {
        // The profile declares the reserve size. An assignment of another size would fail at `sign`, so refuse it here.
        assertReserveSize(assignment.reserve, profile.reserveCount);
      }
      const plan = buildPlan({
        network,
        marker,
        feeRate: Number(text(flag, "fee-rate")),
        issuerPublic: Buffer.from(pubs.issuerPublic, "hex"),
        recoveryPublic: Buffer.from(pubs.recoveryPublic, "hex"),
        creator: text(flag, "creator"),
        sale: noSale ? null : text(flag, "sale"),
        holder: holderFlag(flag.holder, noSale, "plan"),
        change: text(flag, "change"),
        root,
        utxo: { txid: utxo.txid, vout: utxo.vout, value: BigInt(utxo.value), script: Buffer.from(utxo.script, "hex") },
        ...planContent(canonical, batchSize, await mainnetOrCollectionField(network, pubs.issuerPublic, root, assignment.saleCommitment, profile)),
        reserve: new Set(assignment.reserve),
      });
      process.stdout.write(`${summary(plan, flag["show-marker"] === true)}\n`);
      if (flag["dry-run"]) return;
      writeFileSync(text(flag, "out"), `${JSON.stringify(plan)}\n`);
      return;
    }
    await init();
    const passphrase = await readPassphrase("Keyfile passphrase: ");
    const secrets = openKeyfile(text(flag, "key"), passphrase);
    passphrase.fill(0);
    try {
      const plan = earlyPlan ?? JSON.parse(readFileSync(text(flag, "plan"), "utf8")) as MintPlan;
      const noSale = plan.noSale === true;
      if (profile && profile.sale === noSale) throw new Error("the plan and the collection profile disagree about the sale");
      if (noSale && flag.sale !== undefined) throw new Error("this plan has no sale, so sign takes no --sale");
      let reserveIds: number[];
      let saleIds: number[] = [];
      const traitPieces: { id: number; attributes: { trait_type: string; value: string }[] }[] = [];
      if (canonical) {
        for (let i = 0; i < canonical.items.length; i += 1) {
          traitPieces.push({ id: i + 1, attributes: await attributesOf(canonical.items[i].metadata ?? new Uint8Array()) });
        }
      }
      if (priceField && profile) {
        // The reserve and the sale list belong to the launch, not to the price. What the price needs from the
        // assignment is the sale commitment, an independent record of the hash of this collection's secret.
        if (typeof flag.assignment !== "string") throw new Error("a price plan needs --assignment, the file from assign, to check the sale secret against its sale commitment");
        const recorded = JSON.parse(readFileSync(flag.assignment, "utf8")) as { saleCommitment?: string };
        const seed = Buffer.from(saleSecretOf(secrets));
        try {
          const failed = priceSigningChecks({ seed, commitment: recorded.saleCommitment, field: priceField, collectionSchema: profile.schema }).filter((check) => !check.pass);
          if (failed.length) throw new Error(failed.map((check) => `${check.name}: ${check.detail}`).join("; "));
        } finally {
          seed.fill(0);
        }
        reserveIds = [];
      } else if (noSale) {
        if (typeof flag.assignment === "string") assertNoSaleAssignment(JSON.parse(readFileSync(flag.assignment, "utf8")) as { reserve?: number[]; sale?: number[]; saleCommitment?: string });
        reserveIds = [];
      } else if (typeof flag.assignment === "string") {
        const parsed = JSON.parse(readFileSync(flag.assignment, "utf8")) as { reserve: number[]; sale?: number[] };
        reserveIds = parsed.reserve;
        saleIds = parsed.sale ?? [];
      } else {
        const reserveSpecifier = "../protocol/reserve.mjs";
        const reserve = await import(reserveSpecifier) as { selectReserve: (pieces: { id: number; attributes: { trait_type: string; value: string }[] }[], seed: Buffer, options: { groups: CollectionProfile["reserveGroups"]; extra: number }) => { reserve: number[]; sale: number[] } };
        if (!canonical) throw new Error("missing --zip");
        if (!profile) throw new Error("missing --collection");
        const selected = reserve.selectReserve(traitPieces, Buffer.from(saleSecretOf(secrets)), { groups: profile.reserveGroups, extra: profile.reserveExtra });
        reserveIds = selected.reserve;
        saleIds = selected.sale;
      }
      // The indexer repeats this selection after the seed is revealed. Refuse to
      // sign a reserve it would not reproduce. Rehearsal plans have no zip; their
      // builders already ran the same check.
      if (canonical && profile && !noSale) {
        const genesisReveal = plan.reveals.find((reveal) => reveal.name === "genesis");
        const field = genesisReveal ? genesisFieldFromLeaf(genesisReveal.leaf, plan.marker) : null;
        const seed = Buffer.from(saleSecretOf(secrets));
        try {
          const reproduction = await reserveReproductionChecks({
            seed,
            pieces: traitPieces,
            reserve: reserveIds,
            sale: saleIds,
            field,
            profile,
          });
          const failed = reproduction.filter((check) => !check.pass);
          if (failed.length) throw new Error(failed.map((check) => `${check.name}: ${check.detail}`).join("; "));
        } finally {
          seed.fill(0);
        }
      }
      if (secrets.issuerPublic !== plan.issuerPublic) throw new Error("keyfile does not match the plan");
      const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid?: unknown; vout?: unknown };
      if (typeof utxo.txid !== "string" || typeof utxo.vout !== "number") throw new Error("--utxo must be the funding file, with txid and vout");
      // Rebuild the genesis and every batch from the zip, with the issuer key and the sale commitment taken
      // from the keyfile, not from the plan. A price plan has no zip: `signPlan` rebuilds it from its own
      // price record, which was checked against the assignment above.
      const content = canonical && profile && !priceField
        ? planContent(canonical, batchSize, await mainnetOrCollectionField(
          plan.network,
          secrets.issuerPublic,
          root,
          noSale ? undefined : createHash("sha256").update(saleSecretOf(secrets)).digest("hex"),
          profile,
        ))
        : undefined;
      const signed = signPlan(plan, secrets.issuerSecret, new Set(reserveIds), {
        fundingTxid: utxo.txid,
        fundingVout: utxo.vout,
        creator: text(flag, "creator"),
        sale: noSale ? null : text(flag, "sale"),
        holder: holderFlag(flag.holder, noSale, "sign") ?? null,
        change: text(flag, "change"),
      }, profile?.root, priceField ? 0 : profile?.reserveCount, content);
      process.stdout.write(`${summary(signed, flag["show-marker"] === true)}\n`);
      if (flag["dry-run"]) return;
      writeFileSync(text(flag, "out"), `${JSON.stringify(signed)}\n`);
    } finally {
      zeroSecrets(secrets);
    }
    return;
  }
  if (command === "broadcast" && existsSync(text(flag, "plan")) && statSync(text(flag, "plan")).isDirectory()) {
    // A pins-collection/2 plan folder: one transaction at a time, safe to run again.
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : readPlanDir(text(flag, "plan")).network);
    assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
    const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
    if (flag["confirm-timeout"] === true) throw new Error("--confirm-timeout needs a number of seconds");
    const confirmTimeoutSeconds = typeof flag["confirm-timeout"] === "string" ? Number(flag["confirm-timeout"]) : undefined;
    const result = await broadcastPlanDir(text(flag, "plan"), rpc, { network, typed: typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined, mine: flag.mine === true, confirmTimeoutSeconds });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "broadcast") {
    const plan = JSON.parse(readFileSync(text(flag, "plan"), "utf8")) as MintPlan;
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : plan.network);
    assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
    const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
    if (flag["confirm-timeout"] === true) throw new Error("--confirm-timeout needs a number of seconds");
    const confirmTimeoutSeconds = typeof flag["confirm-timeout"] === "string" ? Number(flag["confirm-timeout"]) : undefined;
    const result = await broadcastPlan(plan, rpc, {
      network,
      typed: typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined,
      mine: flag.mine === true,
      confirmTimeoutSeconds,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === "preflight" && single) {
    await preflightSingle(flag);
    return;
  }
  if (command === "preflight") {
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
    assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
    const unsigned = JSON.parse(readFileSync(text(flag, "plan"), "utf8")) as MintPlan;
    const signed = JSON.parse(readFileSync(text(flag, "signed"), "utf8")) as MintPlan;
    const assignment = JSON.parse(readFileSync(text(flag, "assignment"), "utf8")) as { reserve: number[]; sale?: number[] };
    const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid: string; vout: number; value: string; script: string };
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string };
    const profile = await readProfile(flag, true);
    const canonical = await loadCanonical(text(flag, "zip"), shapeOf(profile));
    const leaves = canonical.items.map((item, index) => leafPreimage(index + 1, item.body, item.metadata ?? new Uint8Array()));
    const root = merkleRoot(leaves);
    const pieces = [];
    for (let i = 0; i < canonical.items.length; i += 1) {
      pieces.push({ id: i + 1, attributes: await attributesOf(canonical.items[i].metadata ?? new Uint8Array()) });
    }
    const checks = [];
    if (signed.network !== network || unsigned.network !== network) {
      checks.push({ name: "plan network", pass: false, detail: `unsigned ${unsigned.network}, signed ${signed.network}, asked ${network}` });
    } else {
      checks.push({ name: "plan network", pass: true, detail: network });
    }
    const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
    checks.push(...await nodeRows(rpc, network));
    checks.push(rootCheck(root, profile.root));
    checks.push(...quotaChecks(assignment.reserve, pieces, profile.reserveGroups, profile.reserveExtra));
    const funding = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
    const noSale = !profile.sale;
    if (noSale || signed.noSale === true) {
      const agree = noSale === (signed.noSale === true);
      checks.push({
        name: "sale declaration",
        pass: agree,
        detail: agree ? "the profile and the plan declare no sale" : "the plan and the collection profile disagree about the sale",
      });
    }
    checks.push(...addressChecks(network, signed.creator, signed.noSale ? null : signed.sale, signed.change, funding, signed.holder));
    checks.push(...await fundingRows(rpc, utxo, signed));
    checks.push(feeRateCheck(signed.feeRate));
    checks.push(...weightChecks(signed));
    checks.push(...signedBodyChecks(unsigned, signed));
    const genesis = signed.reveals.find((reveal) => reveal.name === "genesis");
    const field = genesis ? genesisFieldFromLeaf(genesis.leaf, signed.marker) : null;
    checks.push(...genesisChecks(field, {
      schema: profile.schema,
      name: profile.name,
      supply: profile.supply,
      first: profile.first,
      namePrefix: profile.namePrefix,
      itemType: profile.itemType,
      root: profile.root,
      sale: profile.sale,
    }));
    // Same selection the indexer runs at seed reveal. The sale secret is read
    // and wiped. Without --key the rows fail, so a mismatch cannot be skipped.
    if (noSale) {
      // Nothing to reproduce: no sale secret, no reserve, no sale list. The rows above and the quota rows cover it.
    } else if (typeof flag.key !== "string") {
      checks.push({ name: "seed hash", pass: false, detail: "pass --key so preflight can hash the sale secret" });
      checks.push({ name: "reserve reproduction", pass: false, detail: "sale secret was not provided" });
      checks.push({ name: "sale complement", pass: false, detail: "sale secret was not provided" });
    } else {
      const passphrase = await readPassphrase("Keyfile passphrase: ");
      const secrets = openKeyfile(flag.key, passphrase);
      passphrase.fill(0);
      const seed = Buffer.from(saleSecretOf(secrets));
      try {
        if (secrets.issuerPublic !== pubs.issuerPublic) throw new Error("keyfile does not match the public file");
        checks.push(...await reserveReproductionChecks({
          seed,
          pieces,
          reserve: assignment.reserve,
          sale: assignment.sale ?? [],
          field,
          profile,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : "reserve reproduction failed";
        checks.push({ name: "reserve reproduction", pass: false, detail: message });
      } finally {
        seed.fill(0);
        zeroSecrets(secrets);
      }
    }
    process.stdout.write(formatReport(checks));
    if (!reportOk(checks)) process.exitCode = 1;
    return;
  }
  if (command === "price") {
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic: string };
    const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid: string; vout: number; value: string; script: string };
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
    if (flag.schema === true) throw new Error("missing --schema");
    // Same mask the indexer takes. Omitted means the launch collection schema,
    // which derives the launch price text. Mainnet takes pins-collection/1 and pins-collection/2 only.
    const collectionSchema = typeof flag.schema === "string" ? flag.schema : LAUNCH_COLLECTION_SCHEMA;
    if (network === "mainnet" && !isMainnetCollectionSchema(collectionSchema)) {
      throw new Error("mainnet refuses a rehearsal schema");
    }
    const schema = priceSchemaFor(collectionSchema);
    if (network === "mainnet" && schema !== LAUNCH_PRICE_SCHEMA) {
      throw new Error("mainnet refuses a rehearsal price schema");
    }
    const price = parsePrice(JSON.parse(readFileSync(text(flag, "price"), "utf8")));
    const genesis = text(flag, "genesis");
    if (!/^[0-9a-f]{64}i[0-9]+$/.test(genesis)) throw new Error("--genesis must be a P2MR Inscription id");
    const profile = await readProfile(flag, false);
    // A price opens a sale (PINS-6 §5.1). A collection that declares no sale has none to open.
    if (profile && !profile.sale) throw new Error("the collection profile declares no sale, so there is no price P2MR Inscription to build");
    const root = profile?.root ?? text(flag, "root");
    if (!/^[0-9a-f]{64}$/.test(root)) throw new Error("--root must be 64 hex characters");
    const field5 = await encodePriceField({ genesis, price, schema });
    const plan = buildPlan({
      network,
      marker: parseMarker(typeof flag.marker === "string" ? flag.marker : undefined),
      feeRate: Number(text(flag, "fee-rate")),
      issuerPublic: Buffer.from(pubs.issuerPublic, "hex"),
      recoveryPublic: Buffer.from(pubs.recoveryPublic, "hex"),
      creator: text(flag, "creator"),
      sale: text(flag, "sale"),
      change: text(flag, "change"),
      root,
      utxo: { txid: utxo.txid, vout: utxo.vout, value: BigInt(utxo.value), script: Buffer.from(utxo.script, "hex") },
      genesis: { body: priceBody(schema), leafList: new Uint8Array(), field5, bodyType: "text/plain" },
      batches: [],
      reserve: new Set(),
    });
    process.stdout.write(`${summary(plan, flag["show-marker"] === true)}\nprice schema ${schema}\n`);
    if (flag["dry-run"]) return;
    writeFileSync(text(flag, "out"), `${JSON.stringify(plan)}\n`);
    process.stdout.write("Wrote the price plan. It is not a launch. Sign it, then broadcast it before the sale opens. The first confirmed valid price P2MR Inscription is the one indexers keep.\n");
    return;
  }
  throw new Error(command === undefined ? overviewText().trimEnd() : `unknown command ${command}\n${overviewText().trimEnd()}`);
}

async function mainnetOrCollectionField(
  network: ReturnType<typeof parseNetwork>,
  issuer: string,
  root: string,
  saleCommitment: string | undefined,
  profile: CollectionProfile | null,
): Promise<Uint8Array> {
  if (!profile) throw new Error("missing --collection");
  if (!profile.sale) {
    // The genesis of a collection with no sale has the eight base keys, on every network.
    if (saleCommitment !== undefined) throw new Error("the collection profile declares no sale, but the assignment has a saleCommitment");
    return encodeGenesisField({
      schema: profile.schema,
      name: profile.name,
      supply: profile.supply,
      first: profile.first,
      namePrefix: profile.namePrefix,
      itemType: profile.itemType,
      root,
      issuer,
    });
  }
  // A collection with a sale carries the commitment of its sale secret on every network. Mainnet refuses an
  // assignment without it. Regtest and testnet4 accept an assignment that has none and write the genesis
  // without it, which is a collection that declares no sale commitment.
  const valid = saleCommitment !== undefined && /^[0-9a-f]{64}$/.test(saleCommitment);
  if (network === "mainnet" && !valid) throw new Error("assignment is missing saleCommitment; run assign again");
  if (saleCommitment !== undefined && !valid) throw new Error("the saleCommitment of the assignment is not 64 lowercase hex characters; run assign again");
  return encodeGenesisField({
    schema: profile.schema,
    name: profile.name,
    supply: profile.supply,
    first: profile.first,
    namePrefix: profile.namePrefix,
    itemType: profile.itemType,
    root,
    issuer,
    ...(saleCommitment === undefined ? {} : { saleCommitment }),
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "inscriber command failed";
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
