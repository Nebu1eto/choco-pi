import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CodexToolProvider } from "../src/adapter/codex-tool-provider.ts";
import {
  CodexWebRunTransportError,
  executeOpenAICodexWebRun,
} from "../src/tools/web-run/backend.ts";

function provider(): CodexToolProvider {
  return {
    route: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    responsesUrl: "https://chatgpt.com/backend-api/codex/responses",
    searchUrl: "https://chatgpt.com/backend-api/codex/alpha/search",
    model: "gpt-5.6-sol",
    token: "openai-subscription-token",
    accountId: "account-1",
  };
}

interface TransportFailure {
  kind: string;
  message: string;
}

async function failureOf(binaryPath: string): Promise<TransportFailure> {
  let failure: TransportFailure | undefined;
  await assert.rejects(
    executeOpenAICodexWebRun({
      binaryPath,
      params: { search_query: [{ q: "failure" }] },
      provider: provider(),
      sessionId: "process-failure",
    }),
    (error) => {
      assert.ok(error instanceof CodexWebRunTransportError);
      failure = { kind: error.kind, message: error.message };
      return true;
    },
  );
  assert.ok(failure);
  return failure;
}

test("web_run process failures map to transport error kinds with redacted detail", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web-run-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const notExecutable = join(dir, "not-executable");
  await writeFile(notExecutable, "#!/bin/sh\nexit 0\n");
  const exitsWithStderr = join(dir, "exits-with-stderr");
  await writeFile(
    exitsWithStderr,
    "#!/bin/sh\ncat >/dev/null\necho 'upstream openai-subscription-token failed' >&2\nexit 3\n",
  );
  await chmod(exitsWithStderr, 0o755);
  const exitsSilently = join(dir, "exits-silently");
  await writeFile(exitsSilently, "#!/bin/sh\ncat >/dev/null\nexit 4\n");
  await chmod(exitsSilently, 0o755);
  assert.deepEqual(await failureOf(join(dir, "missing")), {
    kind: "missing_binary",
    message: `spawn ${join(dir, "missing")} ENOENT`,
  });
  assert.deepEqual(await failureOf(notExecutable), {
    kind: "transport",
    message: `spawn ${notExecutable} EACCES`,
  });
  assert.deepEqual(await failureOf(exitsWithStderr), {
    kind: "transport",
    message: "upstream [redacted] failed",
  });
  assert.deepEqual(await failureOf(exitsSilently), {
    kind: "transport",
    message: "web_run exited with code 4",
  });
});
