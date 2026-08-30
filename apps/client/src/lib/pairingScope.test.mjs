import assert from "node:assert/strict";
import test from "node:test";
import {
  didPairingScopeChange,
  retainSetupPairingLink,
} from "./pairingScope.ts";

test("initial context loading does not look like a pairing replacement", () => {
  assert.equal(didPairingScopeChange(null, "peer-a"), false);
});

test("replacing or removing a pairing changes the conversation scope", () => {
  assert.equal(didPairingScopeChange("peer-a", "peer-b"), true);
  assert.equal(didPairingScopeChange("peer-a", ""), true);
});

test("settings updates for the same pairing retain conversation state", () => {
  assert.equal(didPairingScopeChange("peer-a", "peer-a"), false);
});

test("setup retains its sharing link while pairing advances", () => {
  const link = "securecomms://connect?profile=secret";
  assert.equal(retainSetupPairingLink("", `  ${link}  `), link);
  assert.equal(retainSetupPairingLink(link, ""), link);
  assert.equal(
    retainSetupPairingLink(link, "securecomms://connect?profile=rotated"),
    link,
  );
});
