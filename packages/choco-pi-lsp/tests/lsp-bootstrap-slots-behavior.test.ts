import assert from "node:assert/strict";
import test from "node:test";
import {
  BOOTSTRAP_CLIENT_FACTORIES,
  callClient,
  degradedClient,
  loadClientSlots,
  readyClient,
  type ClientSlot,
} from "../clients/bootstrap.ts";
import { RuffClient } from "../clients/ruff-client.ts";

interface Greeter {
  greet(name: string): string;
}

test("a bundle degrades only the clients whose load fails", async () => {
  const biomeFailure = new Error("biome import failed");
  const opengrepFailure = new Error("opengrep import failed");
  const clients = await loadClientSlots({
    ...BOOTSTRAP_CLIENT_FACTORIES,
    biomeClient: () => Promise.reject(biomeFailure),
    opengrepClient: () => Promise.reject(opengrepFailure),
  });
  assert.deepEqual(clients.biomeClient, degradedClient(biomeFailure));
  assert.deepEqual(clients.opengrepClient, degradedClient(opengrepFailure));
  assert.equal(
    callClient(clients.ruffClient, (ruff) => ruff instanceof RuffClient),
    true,
  );
  const readyNames = Object.entries({ ...clients })
    .filter(([, slot]) => slot.kind === "ready")
    .map(([name]) => name);
  assert.deepEqual(readyNames, [
    "ruffClient",
    "todoScanner",
    "testRunnerClient",
    "metricsClient",
    "complexityClient",
    "goClient",
    "rustClient",
    "agentBehaviorClient",
  ]);
});

test("callClient calls a ready client and skips a degraded one", () => {
  const calls: string[] = [];
  const greet = (slot: ClientSlot<Greeter>) =>
    callClient(slot, (greeter) => {
      calls.push("greet");
      return greeter.greet("lsp");
    });
  assert.equal(greet(readyClient({ greet: (name) => `hello ${name}` })), "hello lsp");
  assert.equal(greet(degradedClient(new Error("greeter failed to load"))), undefined);
  assert.deepEqual(calls, ["greet"]);
});
