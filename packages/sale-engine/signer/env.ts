// SPDX-License-Identifier: Apache-2.0

/**
 * The names of the sale engine's environment settings. Every setting is `<NAMESPACE>_<NAME>`, for example
 * PINS_SALE_STORE. The namespace is PINS unless a site's own entry point picks another one before it reads any
 * setting (setEnvNamespace("SHOP") gives SHOP_SALE_STORE), so a site can keep the names its deployment already uses.
 * The namespace also names the systemd units (`<namespace>-sale-signer`).
 *
 * The network setting is `<NAMESPACE>_SALE_NETWORK` (PINS_SALE_NETWORK), so it never shares a name with the
 * explorer's and indexer's PINS_NETWORK. A site whose deployment already names it `<NAMESPACE>_NETWORK` says so
 * with setEnvNamespace(name, { network: "NETWORK" }).
 */

let namespace = "PINS";
let network: "SALE_NETWORK" | "NETWORK" = "SALE_NETWORK";

/**
 * Pick the namespace of every setting name: upper-case letters and digits, starting with a letter. `network` picks
 * the suffix of the network setting (default SALE_NETWORK).
 */
export function setEnvNamespace(name: string, options: { network?: "SALE_NETWORK" | "NETWORK" } = {}): void {
  if (!/^[A-Z][A-Z0-9]{0,31}$/.test(name)) throw new Error(`the settings namespace must be upper-case letters and digits, got "${name}"`);
  const suffix = options.network ?? "SALE_NETWORK";
  if (suffix !== "SALE_NETWORK" && suffix !== "NETWORK") throw new Error(`the network setting must be SALE_NETWORK or NETWORK, got "${String(suffix)}"`);
  namespace = name;
  network = suffix;
}

/** The full name of the network setting: PINS_SALE_NETWORK by default. */
export function networkEnvName(): string {
  return `${namespace}_${network}`;
}

/** The namespace in use. */
export function envNamespace(): string {
  return namespace;
}

/** The full name of one setting: envName("SALE_STORE") is "PINS_SALE_STORE" by default. */
export function envName(name: string): string {
  return `${namespace}_${name}`;
}

/** The name of one of the engine's systemd units: unitName("signer") is "pins-sale-signer" by default. */
export function unitName(role: "signer" | "node" | "status"): string {
  return `${namespace.toLowerCase()}-sale-${role}`;
}
