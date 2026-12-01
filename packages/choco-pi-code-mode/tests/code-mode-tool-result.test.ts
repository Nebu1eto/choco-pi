import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  formatRuntimeResponseWithArtifacts,
  toCodeModeToolResult,
} from "../src/tools/code-mode/tool-result.ts";
import type { RuntimeContentItem, RuntimeResponse } from "../src/tools/code-mode/types.ts";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);

function imageItem(mimeType: string, bytes: Buffer): RuntimeContentItem {
  return {
    type: "input_image",
    image_url: `data:${mimeType};base64,${bytes.toString("base64")}`,
  };
}

test("formatRuntimeResponseWithArtifacts writes real PNG and JPEG files and emits saved notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-tool-result-"));
  try {
    const response: RuntimeResponse = {
      kind: "result",
      cellId: "cell-img",
      contentItems: [
        { type: "input_text", text: "rendered images" },
        imageItem("image/png", PNG_BYTES),
        imageItem("image/jpeg", JPEG_BYTES),
      ],
    };
    const result = await formatRuntimeResponseWithArtifacts(response, { artifactDir: dir });
    assert.equal(result.details.fullOutputPath, undefined);
    const textBlocks = result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text);
    const imageBlocks = result.content.filter((item) => item.type === "image");
    assert.equal(imageBlocks.length, 2);

    const savedMatches = textBlocks
      .map((line) => line.match(/^\[Image saved to (.+) \((image\/[^,]+), (\d+) bytes\)\]$/))
      .filter((match): match is RegExpMatchArray => match !== null);
    assert.equal(savedMatches.length, 2);

    const pngPath = savedMatches[0]?.[1];
    const jpegPath = savedMatches[1]?.[1];
    assert.ok(pngPath && pngPath.endsWith(".png"));
    assert.ok(jpegPath && jpegPath.endsWith(".jpg"));
    assert.equal(savedMatches[0]?.[2], "image/png");
    assert.equal(Number(savedMatches[0]?.[3]), PNG_BYTES.length);
    assert.equal(savedMatches[1]?.[2], "image/jpeg");
    assert.equal(Number(savedMatches[1]?.[3]), JPEG_BYTES.length);

    assert.deepEqual(await readFile(pngPath), PNG_BYTES);
    assert.deepEqual(await readFile(jpegPath), JPEG_BYTES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatRuntimeResponseWithArtifacts saves all >4 images while capping inline blocks at 4", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-tool-result-cap-"));
  try {
    const items: RuntimeContentItem[] = [];
    for (let i = 0; i < 6; i += 1) {
      items.push(imageItem("image/png", Buffer.concat([PNG_BYTES, Buffer.from([i])])));
    }
    const response: RuntimeResponse = {
      kind: "result",
      cellId: "cell-many",
      contentItems: items,
    };
    const result = await formatRuntimeResponseWithArtifacts(response, { artifactDir: dir });
    const imageBlocks = result.content.filter((item) => item.type === "image");
    assert.equal(imageBlocks.length, 4);

    const textBlocks = result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text);
    const savedNotes = textBlocks.filter((line) => line.startsWith("[Image saved to "));
    assert.equal(savedNotes.length, 6);
    assert.ok(textBlocks.includes("[2 code-mode images omitted]"));

    for (let i = 0; i < savedNotes.length; i += 1) {
      const match = savedNotes[i]?.match(/^\[Image saved to (.+) \(image\/png, \d+ bytes\)\]$/);
      assert.ok(match?.[1]);
      const bytes = await readFile(match[1]);
      assert.deepEqual(bytes, Buffer.concat([PNG_BYTES, Buffer.from([i])]));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatRuntimeResponseWithArtifacts preserves head + tail and spills full over-budget text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-tool-result-spill-"));
  try {
    const headMarker = "HEAD_START_MARKER_0001";
    const tailMarker = "TAIL_END_MARKER_9999";
    const middle = "M".repeat(2000);
    const fullText = `${headMarker}\n${middle}\n${tailMarker}`;
    const response: RuntimeResponse = {
      kind: "result",
      cellId: "cell-trunc",
      maxOutputTokens: 50,
      contentItems: [{ type: "input_text", text: fullText }, imageItem("image/png", PNG_BYTES)],
    };

    const result = await formatRuntimeResponseWithArtifacts(response, { artifactDir: dir });
    const spillPath = result.details.fullOutputPath;
    assert.ok(spillPath);
    assert.equal(await readFile(spillPath, "utf8"), fullText);

    const textBlocks = result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text);
    const body = textBlocks[1] ?? "";
    assert.ok(body.includes(headMarker));
    assert.ok(body.includes(tailMarker));
    assert.ok(body.includes(spillPath));
    assert.ok(body.includes("tokens truncated"));
    assert.ok(textBlocks.some((line) => line.startsWith("[Image saved to ")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sync toCodeModeToolResult remains compatible", () => {
  const result = toCodeModeToolResult({
    kind: "result",
    cellId: "cell-sync",
    contentItems: [{ type: "input_text", text: "ok" }],
  });
  assert.deepEqual(result.content, [
    { type: "text", text: "Script completed" },
    { type: "text", text: "ok" },
  ]);
});

test("formatRuntimeResponseWithArtifacts preserves alternating text and image order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-tool-result-order-"));
  try {
    const response: RuntimeResponse = {
      kind: "result",
      cellId: "cell-order",
      contentItems: [
        { type: "input_text", text: "before" },
        imageItem("image/png", PNG_BYTES),
        { type: "input_text", text: "after" },
        imageItem("image/jpeg", JPEG_BYTES),
      ],
    };
    const result = await formatRuntimeResponseWithArtifacts(response, { artifactDir: dir });
    assert.equal(result.content.length, 7);
    assert.deepEqual(result.content[0], { type: "text", text: "Script completed" });
    assert.deepEqual(result.content[1], { type: "text", text: "before" });
    assert.equal(result.content[2]?.type, "text");
    assert.match(
      result.content[2]?.type === "text" ? result.content[2].text : "",
      /^\[Image saved to .+\.png \(image\/png, \d+ bytes\)\]$/,
    );
    assert.equal(result.content[3]?.type, "image");
    assert.equal(
      result.content[3]?.type === "image" ? result.content[3].mimeType : "",
      "image/png",
    );
    assert.deepEqual(result.content[4], { type: "text", text: "after" });
    assert.equal(result.content[5]?.type, "text");
    assert.match(
      result.content[5]?.type === "text" ? result.content[5].text : "",
      /^\[Image saved to .+\.jpg \(image\/jpeg, \d+ bytes\)\]$/,
    );
    assert.equal(result.content[6]?.type, "image");
    assert.equal(
      result.content[6]?.type === "image" ? result.content[6].mimeType : "",
      "image/jpeg",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
