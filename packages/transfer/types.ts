// SPDX-License-Identifier: Apache-2.0

/**
 * Types of the transfer engine. A transfer moves P2MR Inscriptions that sit at offset 0 of their own outputs to
 * P2MR recipients, one output per item, with fees paid by one separate funding coin that holds no P2MR Inscription.
 */

export type Network = "mainnet" | "testnet4" | "regtest";

/** `gift` and `move` move items; `release` and `cpfp` are self-spends of a funding coin and move no item. */
export type Kind = "gift" | "move" | "release" | "cpfp";

/** One finding of a check. A `warning` is reported and does not block. */
export type Problem = { code: string; message: string; index?: number; warning?: true };

/** One row of an allow-list: the only items that may move. */
export type AllowRow = {
  inscription: string;
  outpoint: string;
  contentType: string;
  value: bigint;
  /** Move rows only: the record kind the item must parse as. */
  recordKind?: "genesis" | "leaf-list";
  label?: string;
};

export type TransferItem = { inscription: string; outpoint: string; recipient: string; label?: string };

export type TransferRequest = {
  requestId: string;
  network: Network;
  kind: Kind;
  /** 32-byte public key (hex) of the address that holds the items. Its script and leaf are derived, never supplied. */
  holderKey: string;
  /** 32-byte public key (hex) of the funding address. The change goes back to the same address. */
  fundingKey: string;
  /** `gift` and `move`: 1 or more. `release` and `cpfp`: none. */
  items: TransferItem[];
  /** Exactly one outpoint. For `cpfp`, the change output of the stuck transaction. */
  funding: string;
  /** Milli-bits per weight unit (1,000 is 1 bit/WU). */
  feeRateMilli: bigint;
  acceptDuplicateRecipients?: boolean;
};

/** A cap, or the explicit opt-out `"disabled"`. Leaving a cap out means its default, never "no cap". */
export type Cap = bigint | "disabled";

export type FeeCaps = { maxFee: Cap; maxFeeRateMilli: Cap };

export type Policy = {
  allow: AllowRow[];
  /** P3: what must be held at the holder address (the allow-list rows not yet sent, and any not-yet-moved records). */
  expectedHeld: { inscription: string; outpoint: string }[];
  /** Records that must sit at a known place (P3 canaries). */
  canaries: { inscription: string; outpoint: string }[];
  /** Move kind: the only legal recipient. */
  coldAddress?: string;
  forbidRecipients: string[];
  minFeeRateMilli: bigint;
  caps: FeeCaps;
  itemConfirmations: number;
  fundingConfirmations: number;
  changeFloor: bigint;
  mainnet: boolean;
  /** P5: reveal txids of the collection's records (the genesis reveal, which also reveals the leaf list). */
  recordTxids?: string[];
  /** P3: the collection view that must not change, when the caller pins one. */
  collection?: { root: string; supply: number; authentic: number } | null;
  /**
   * Explicit opt-in for single-account transfers where `holderKey` and `fundingKey` derive the same address (one-pass
   * signing). Default (`false` or omitted): holder and funding must be distinct accounts (two-pass signing).
   */
  allowSameAccountFunding?: boolean;
};

/** Facts a source may be unable to observe. */
export type NotObserved = "indexer-standards" | "indexer-one-tip" | "holder-list" | "funding-address-total";

/** What the node says about one output. */
export type OutputFact = {
  outpoint: string;
  exists: boolean;
  spent: boolean;
  mempoolSpent: boolean;
  /** The transaction that spends it in the mempool, when the source names it (the explorer's `outspend`); only set with `mempoolSpent`. */
  mempoolSpender?: string;
  value?: bigint;
  scriptHex?: string;
  confirmations: number;
  coinbaseImmature: boolean;
};

/** What the indexer says about one output (`GET /output/{outpoint}`). */
export type IndexedOutput = { outpoint: string; known: boolean; rows: { id: string; offset: string; state: string }[] };

export type InscriptionFact = { id: string; contentType: string; fields: { tag: number; value: string }[]; flags: string[] };

export type TransferFacts = {
  nodeChain: string;
  nodeSyncing: boolean;
  indexerNetwork: string;
  standards: string[];
  schemas: Record<string, string>;
  /** Browser only: what the wallet's `getChain()` said, mapped to a network name. */
  walletNetwork?: string;
  /** Freshness: the problem `indexerTipProblem` found, or null. */
  tipProblem: string | null;
  /** Every indexer answer of this fact set carried this one tip. False when the tip moved while reading. */
  oneTip: boolean;
  items: Record<string, OutputFact>;
  itemsIndexed: Record<string, IndexedOutput>;
  inscriptions: Record<string, InscriptionFact>;
  funding: OutputFact;
  fundingIndexed: IndexedOutput;
  /**
   * CPFP only: the parent's change, checked against the ledger and the node's mempool by `checkPendingChange`
   * (`pending-change.ts`), with the coin's value read from the verified raw bytes. Only the CLI's server path sets it,
   * after that check. The library still trusts it only when the ledger view names the same parent for this outpoint
   * (P14 and P18 both re-check) and the node's value of the coin equals `value`.
   */
  fundingPendingChange?: { indexed: IndexedOutput; parent: string; value: bigint };
  /**
   * Release only: the funding coin is spent in the mempool by the send this release replaces. Only the CLI's server
   * path sets it, after `checkReplacedSpend` (`pending-change.ts`) checked the ledger record, the recorded bytes and the
   * node's spender of the coin. It lifts P13's "spent" for that mempool spend only, and only when the ledger view
   * names the same send as the one waiting with this coin (`LedgerView.replaceable`).
   */
  fundingReplaces?: { parent: string; spender: string };
  /** Release only: why `checkReplacedSpend` refused; P13 quotes it. */
  fundingReplacesRefused?: string;
  /** CPFP only: why `checkPendingChange` refused the funding coin; P14 quotes it. */
  fundingPendingRefused?: string;
  /** P3: rows held at the holder address (whole list), or null when it was not read. */
  holderHeld: { inscription: string; outpoint: string }[] | null;
  /** P3: where each canary is, by P2MR Inscription id. */
  canaryAt: Record<string, string | null>;
  fundingAddressTotal: number | null;
  /**
   * Facts this source did not observe. Preflight never treats them as passed: each one is reported as "not checked by
   * this source" and is checked on the server (see `docs/transfer.md`, "What each source observes").
   */
  notObserved?: NotObserved[];
  collection?: { root: string; supply: number; authentic: number } | null;
};

/** What the ledger says, as preflight needs it. Empty on a computer that holds no ledger. */
export type LedgerView = {
  sentItem: (outpoint: string) => string | null;
  liveItem: (outpoint: string) => { sendId: string; state: string } | null;
  liveFunding: (outpoint: string) => { sendId: string; state: string } | null;
  /** The send whose change this is, while that send waits in the mempool (a cpfp spends it before any indexer can). */
  pendingChange?: (outpoint: string) => { sendId: string; state: string } | null;
  /** The one send waiting in the mempool (`broadcast` or `seen`) that spends this funding coin: what a release may replace. */
  replaceable?: (outpoint: string) => { sendId: string; state: string; txid: string } | null;
};

export const EMPTY_LEDGER_VIEW: LedgerView = { sentItem: () => null, liveItem: () => null, liveFunding: () => null };
