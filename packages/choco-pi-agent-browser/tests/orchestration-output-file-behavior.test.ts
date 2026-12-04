import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import type { AgentBrowserToolResult } from "../extensions/agent-browser/lib/orchestration/browser-run/types.ts";
import { applyAgentBrowserOutputPath } from "../extensions/agent-browser/lib/orchestration/output-file.ts";

async function withWorkspace(run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "piab-output-file-"));
  try {
    await run(cwd);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

function textResult(
  text: string,
  details: AgentBrowserToolResult["details"],
): AgentBrowserToolResult {
  return { content: [{ text, type: "text" }], details, isError: false };
}

function firstText(result: AgentBrowserToolResult): string {
  const first = result.content?.[0];
  return first?.type === "text" ? first.text : "";
}

test("output_path absent leaves the result untouched", async () => {
  await withWorkspace(async (cwd) => {
    const result = textResult("hello", { successCategory: "completed" });
    assert.equal(await applyAgentBrowserOutputPath({ cwd, result }), result);
  });
});

test("failed results are returned without writing an output file", async () => {
  await withWorkspace(async (cwd) => {
    const errored = { ...textResult("boom", {}), isError: true };
    assert.equal(
      await applyAgentBrowserOutputPath({ cwd, outputPath: "out.txt", result: errored }),
      errored,
    );
    const failure = textResult("boom", { resultCategory: "failure" });
    assert.equal(
      await applyAgentBrowserOutputPath({ cwd, outputPath: "out.txt", result: failure }),
      failure,
    );
  });
});

test("details.data is saved as pretty JSON and the notice is appended to the first text block", async () => {
  await withWorkspace(async (cwd) => {
    const result = textResult("page", { data: { a: 1 }, successCategory: "completed" });
    const saved = await applyAgentBrowserOutputPath({
      cwd,
      outputPath: "@nested/out.json",
      result,
    });
    const written = await readFile(join(cwd, "nested/out.json"), "utf8");
    assert.equal(written, '{\n  "a": 1\n}\n');
    assert.deepEqual(saved.content, [
      {
        text:
          "page\n\nOutput file: nested/out.json (" +
          String(Buffer.byteLength(written)) +
          " bytes from details.data).",
        type: "text",
      },
    ]);
    assert.deepEqual(saved.details, {
      data: { a: 1 },
      outputFile: {
        absolutePath: join(cwd, "nested/out.json"),
        bytes: Buffer.byteLength(written),
        path: "nested/out.json",
        source: "details.data",
        status: "saved",
      },
      successCategory: "completed",
    });
  });
});

test("text content is saved verbatim and preserveTextContent keeps the visible content", async () => {
  await withWorkspace(async (cwd) => {
    const result: AgentBrowserToolResult = {
      content: [
        { text: "one", type: "text" },
        { text: "two", type: "text" },
      ],
      details: "plain",
      isError: false,
    };
    const saved = await applyAgentBrowserOutputPath({
      cwd,
      outputPath: "out.txt",
      preserveTextContent: true,
      result,
    });
    assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "one\n\ntwo");
    assert.equal(saved.content, result.content);
    assert.deepEqual(saved.details, {
      outputFile: {
        absolutePath: join(cwd, "out.txt"),
        bytes: 8,
        path: "out.txt",
        source: "content.text",
        status: "saved",
      },
    });
  });
});

test("an output_path that aliases a browser artifact is rejected without overwriting it", async () => {
  await withWorkspace(async (cwd) => {
    await writeFile(join(cwd, "shot.png"), "png");
    const result: AgentBrowserToolResult = {
      content: [{ data: "AA==", mimeType: "image/png", type: "image" }],
      details: { artifacts: [{ path: "shot.png" }], successCategory: "completed" },
      isError: false,
    };
    const rejected = await applyAgentBrowserOutputPath({ cwd, outputPath: "./shot.png", result });
    assert.equal(rejected.isError, true);
    assert.equal(await readFile(join(cwd, "shot.png"), "utf8"), "png");
    assert.match(
      firstText(rejected),
      /^Output file rejected: output_path resolves to the same file/u,
    );
    assert.equal(rejected.content?.[1]?.type, "image");
    assert.deepEqual(Object.keys(rejected.details ?? {}).sort(), [
      "artifacts",
      "failureCategory",
      "outputFile",
      "resultCategory",
    ]);
  });
});

test("write failures mark the result failed and keep an existing failure category", async () => {
  await withWorkspace(async (cwd) => {
    await mkdir(join(cwd, "taken"));
    const withCategory = textResult("page", {
      failureCategory: "custom",
      successCategory: "completed",
    });
    const failed = await applyAgentBrowserOutputPath({
      cwd,
      outputPath: "taken",
      result: withCategory,
    });
    assert.equal(failed.isError, true);
    assert.match(firstText(failed), /^page\n\nOutput file failed: taken \(/u);
    assert.deepEqual(Object.keys(failed.details ?? {}).sort(), [
      "failureCategory",
      "outputFile",
      "resultCategory",
    ]);
    const failedPlain = await applyAgentBrowserOutputPath({
      cwd,
      outputPath: "taken",
      preserveTextContent: true,
      result: textResult("page", "plain"),
    });
    assert.equal(firstText(failedPlain), "page");
    assert.ok(isRecord(failedPlain.details));
    assert.equal(failedPlain.details.failureCategory, "upstream-error");
  });
});

test("output_path into protected browser state is rejected before the result is inspected", async () => {
  await withWorkspace(async (cwd) => {
    const result = textResult("page", { successCategory: "completed" });
    const rejected = await applyAgentBrowserOutputPath({
      cwd,
      outputPath: ".agent-browser/out.txt",
      result,
    });
    assert.equal(rejected.isError, true);
    assert.ok(isRecord(rejected.details));
    assert.equal(rejected.details.failureCategory, "validation-error");
    assert.equal(rejected.details.validationError, firstText(rejected));
  });
});
