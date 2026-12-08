// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { envName, envNamespace, networkEnvName, setEnvNamespace, unitName } from "./env.ts";

test("setting names: PINS by default, PINS_SALE_NETWORK for the network; a namespace renames all, units too", () => {
  assert.equal(envNamespace(), "PINS");
  assert.equal(envName("SALE_STORE"), "PINS_SALE_STORE");
  assert.equal(networkEnvName(), "PINS_SALE_NETWORK", "never the explorer's PINS_NETWORK");
  assert.equal(unitName("signer"), "pins-sale-signer");
  try {
    setEnvNamespace("SHOP2");
    assert.equal(envName("SALE_STORE"), "SHOP2_SALE_STORE");
    assert.equal(networkEnvName(), "SHOP2_SALE_NETWORK");
    assert.deepEqual([unitName("signer"), unitName("node"), unitName("status")], ["shop2-sale-signer", "shop2-sale-node", "shop2-sale-status"]);
    setEnvNamespace("SHOP", { network: "NETWORK" });
    assert.equal(networkEnvName(), "SHOP_NETWORK");
  } finally {
    setEnvNamespace("PINS");
  }
  assert.equal(networkEnvName(), "PINS_SALE_NETWORK", "a later call without the option resets the network name");
});

test("setting names: a namespace must be upper-case letters and digits, starting with a letter", () => {
  for (const bad of ["", "pins", "1PINS", "PI_NS", "PINS ", "LD-PRELOAD", "A".repeat(33)])
    assert.throws(() => setEnvNamespace(bad), /upper-case letters and digits/, bad);
  assert.throws(() => setEnvNamespace("SHOP", { network: "PATH" as "NETWORK" }), /SALE_NETWORK or NETWORK/);
  assert.equal(envNamespace(), "PINS", "a refused name changes nothing");
});
