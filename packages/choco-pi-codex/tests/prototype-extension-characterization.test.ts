import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createPrototypeHost } from "../src/prototype/host.ts";
import type { PrototypeTransport } from "../src/prototype/protocol.ts";
import { scriptedTransport } from "./prototype-support.ts";

async function promptWith(
  connect: (signal: AbortSignal) => Promise<PrototypeTransport>,
): Promise<AssistantMessage> {
  const host = await createPrototypeHost({ mode: "steering", connect });
  try {
    await host.session.prompt("Synthetic test");
    const output = host.session.messages.at(-1);
    assert.equal(output?.role, "assistant");
    return output;
  } finally {
    await host.dispose();
  }
}

test("prototype stream reports prototype connect failures verbatim and hides others", async () => {
  const named = await promptWith(() => Promise.reject(new Error("prototype_custom_failure")));
  assert.equal(named.stopReason, "error");
  assert.equal(named.errorMessage, "prototype_custom_failure");

  const opaque = await promptWith(() => Promise.reject(new Error("socket hang up")));
  assert.equal(opaque.stopReason, "error");
  assert.equal(opaque.errorMessage, "prototype_failed");
});

test("prototype stream accumulates text and usage from a steered turn", async () => {
  const server = scriptedTransport((event, emit) => {
    if (event.type !== "response.create") return;
    emit({ type: "response.created", response: { id: "r1" } });
    emit({ type: "response.output_text.delta", delta: "Hello " });
    emit({ type: "response.output_text.delta", delta: "world" });
    emit({
      type: "response.completed",
      response: { id: "r1", usage: { input_tokens: 11, output_tokens: 4 } },
    });
  });
  const output = await promptWith(() => Promise.resolve(server.transport));
  assert.equal(output.stopReason, "error");
  assert.equal(output.errorMessage, "prototype_steering_not_proven");
  assert.deepEqual(output.content, [{ type: "text", text: "Hello world" }]);
  assert.equal(output.usage.input, 11);
  assert.equal(output.usage.output, 4);
  assert.equal(output.usage.totalTokens, 15);
  assert.equal(server.isClosed(), true);
});
