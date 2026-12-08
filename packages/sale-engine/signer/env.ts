// SPDX-License-Identifier: Apache-2.0

/**
 * The names of the sale engine's environment settings. Every setting is `<NAMESPACE>_<NAME>`, for example
 * PINS_SALE_STORE or PINS_NETWORK. The namespace is PINS unless a site's own entry point picks another one before
 * it reads any setting (setEnvNamespace("SHOP") gives SHOP_SALE_STORE), so a site can keep the names its
 * deployment already uses. The namespace also names the systemd units (`<namespace>-sale-signer`).
 */

let namespace = "PINS";

/** Pick the namespace of every setting name. Upper-case letters and digits, starting with a letter. */
export function setEnvNamespace(name: string): void {
  if (!/^[A-Z][A-Z0-9]{0,31}$/.test(name)) throw new Error(`the settings namespace must be upper-case letters and digits, got "${name}"`);
  namespace = name;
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
