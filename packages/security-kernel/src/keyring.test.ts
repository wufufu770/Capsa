import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandKeyring, MemoryKeyring, buildKeyringCommand, detectSystemKeyring } from "./secrets.ts";

// No test below executes a real system keyring: command mapping is pure and
// detection always receives an explicit probe.

test("buildKeyringCommand maps linux secret-tool get/set/delete", () => {
  assert.deepEqual(buildKeyringCommand("linux", "get", "capsa", "anthropic"), {
    cmd: "secret-tool",
    args: ["lookup", "service", "capsa", "account", "anthropic"],
  });
  assert.deepEqual(buildKeyringCommand("linux", "set", "capsa", "anthropic"), {
    cmd: "secret-tool",
    args: ["store", "--label=capsa", "capsa", "anthropic"],
  });
  assert.deepEqual(buildKeyringCommand("linux", "delete", "capsa", "anthropic"), {
    cmd: "secret-tool",
    args: ["clear", "capsa", "anthropic"],
  });
});

test("buildKeyringCommand maps darwin security get/set/delete", () => {
  assert.deepEqual(buildKeyringCommand("darwin", "get", "capsa", "openai"), {
    cmd: "security",
    args: ["find-generic-password", "-s", "capsa", "-a", "openai", "-w"],
  });
  assert.deepEqual(buildKeyringCommand("darwin", "set", "capsa", "openai"), {
    cmd: "security",
    args: ["add-generic-password", "-U", "-s", "capsa", "-a", "openai", "-w"],
  });
  assert.deepEqual(buildKeyringCommand("darwin", "delete", "capsa", "openai"), {
    cmd: "security",
    args: ["delete-generic-password", "-s", "capsa", "-a", "openai"],
  });
});

test("buildKeyringCommand returns null on win32 and for empty identifiers", () => {
  for (const action of ["get", "set", "delete"] as const) {
    assert.equal(buildKeyringCommand("win32", action, "capsa", "account"), null);
  }
  assert.equal(buildKeyringCommand("linux", "get", "", "account"), null);
  assert.equal(buildKeyringCommand("linux", "get", "capsa", ""), null);
});

test("available() reflects the probe and never throws", () => {
  assert.equal(new CommandKeyring({ platform: "linux", probe: () => false }).available(), false);
  assert.equal(new CommandKeyring({ platform: "linux", probe: () => true }).available(), true);
  assert.equal(new CommandKeyring({ platform: "darwin", probe: () => true }).available(), true);
  assert.equal(new CommandKeyring({ platform: "win32", probe: () => true }).available(), false);
  const throwing = new CommandKeyring({
    platform: "linux",
    probe: () => {
      throw new Error("probe exploded");
    },
  });
  assert.equal(throwing.available(), false);
});

test("detectSystemKeyring returns undefined when probing fails and a keyring when it succeeds", () => {
  assert.equal(detectSystemKeyring({ platform: "linux", probe: () => false }), undefined);
  assert.equal(detectSystemKeyring({ platform: "win32", probe: () => true }), undefined);
  const detected = detectSystemKeyring({ platform: "linux", probe: () => true });
  assert.ok(detected instanceof CommandKeyring);
  assert.equal(detected.available(), true);
});

test("MemoryKeyring roundtrips get/set/delete", () => {
  const keyring = new MemoryKeyring();
  assert.equal(keyring.available(), true);
  assert.equal(keyring.get("capsa", "token"), null);
  keyring.set("capsa", "token", "value-123");
  assert.equal(keyring.get("capsa", "token"), "value-123");
  assert.deepEqual(keyring.list("capsa"), ["token"]);
  assert.equal(keyring.delete("capsa", "token"), true);
  assert.equal(keyring.delete("capsa", "token"), false);
  assert.equal(keyring.get("capsa", "token"), null);
});
