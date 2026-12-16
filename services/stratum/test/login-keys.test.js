// The public key a login reply carries before the address is known: the one this miner last authorized with, else the default's.
import test from "node:test";
import assert from "node:assert/strict";
import { LoginKeys } from "../src/login-keys.js";

test("a miner gets the key it last authorized with, by IP address and name; others get the default's", () => {
  const keys = new LoginKeys();
  assert.equal(keys.keyFor("10.0.0.5", "rig1", "aa"), "aa", "nothing remembered: the default address's key");
  assert.equal(keys.keyFor("10.0.0.5", "rig1", null), null, "and nothing at all without a default");
  keys.remember("10.0.0.5", "rig1", "BB");
  assert.equal(keys.keyFor("10.0.0.5", "rig1", "aa"), "bb");
  assert.equal(keys.keyFor("10.0.0.6", "rig1", "aa"), "aa", "another computer");
  assert.equal(keys.keyFor("10.0.0.5", "rig2", "aa"), "aa", "another miner on the same computer");
});

test("remembered for a day, and for at most so many miners", () => {
  let now = 0;
  const keys = new LoginKeys({ maxEntries: 2, now: () => now });
  keys.remember("ip", "a", "01");
  keys.remember("ip", "b", "02");
  keys.remember("ip", "c", "03");
  assert.equal(keys.keyFor("ip", "a", null), null, "the oldest is forgotten first");
  assert.equal(keys.keyFor("ip", "c", null), "03");
  now = 24 * 60 * 60_000;
  assert.equal(keys.keyFor("ip", "c", "ff"), "ff", "after a day, the default again");
});
