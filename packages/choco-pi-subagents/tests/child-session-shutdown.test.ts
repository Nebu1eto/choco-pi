import assert from "node:assert/strict";
import test from "node:test";
import { emitChildSessionShutdown } from "../src/child-session-cleanup.ts";
import { promiseFrom } from "../src/promise-from.ts";

test("emits session_shutdown(quit) to the child's extension runner before disposal", async () => {
  const events: Array<{ type: string; reason: string }> = [];
  await emitChildSessionShutdown({
    extensionRunner: {
      hasHandlers: (event) => event === "session_shutdown",
      emit: (event) =>
        promiseFrom(() => {
          events.push(event);
        }),
    },
  });
  assert.deepEqual(events, [{ type: "session_shutdown", reason: "quit" }]);
});

test("skips sessions without handlers and swallows handler failures", async () => {
  let emitted = 0;
  const skipped = emitChildSessionShutdown({
    extensionRunner: {
      hasHandlers: () => false,
      emit: () =>
        promiseFrom(() => {
          emitted++;
        }),
    },
  });
  assert.equal(skipped, undefined, "no handlers: synchronous");
  assert.equal(emitted, 0);
  await emitChildSessionShutdown({
    extensionRunner: {
      hasHandlers: () => true,
      emit: () =>
        promiseFrom(() => {
          throw new Error("handler failed");
        }),
    },
  });
  assert.equal(emitChildSessionShutdown({}), undefined, "no runner: synchronous");
});
