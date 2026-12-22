import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { PDFExtractOptions } from "../pdf-extract.ts";
import { requestUrl, settle } from "./test-support.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-pdf-markdown-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const originalKey = process.env.DATALAB_API_KEY;
const originalFetch = globalThis.fetch;
delete process.env.DATALAB_API_KEY;
const { saveWebSearchConfig } = await import("../config-loader.ts");
const { extractPDFToMarkdown, loadPDFConfig } = await import("../pdf-extract.ts");

after(async () => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.DATALAB_API_KEY;
  else process.env.DATALAB_API_KEY = originalKey;
  await rm(agentDir, { recursive: true, force: true });
});

function buildPdf(pageTexts: string[], info: string): ArrayBuffer {
  const objects: string[] = [];
  const pageCount = pageTexts.length;
  const fontId = 3 + pageCount * 2;
  const infoId = fontId + 1;
  const kids = pageTexts.map((_, index) => String(3 + index * 2) + " 0 R").join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push("<< /Type /Pages /Kids [" + kids + "] /Count " + String(pageCount) + " >>");
  for (const text of pageTexts) {
    const contentId = 4 + objects.length - 2;
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents " +
        String(contentId) +
        " 0 R /Resources << /Font << /F1 " +
        String(fontId) +
        " 0 R >> >> >>",
    );
    const stream = text ? "BT /F1 12 Tf 20 150 Td (" + text + ") Tj ET" : "";
    objects.push("<< /Length " + String(stream.length) + " >>\nstream\n" + stream + "\nendstream");
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push(info);
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += String(index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  const xrefOffset = body.length;
  body += "xref\n0 " + String(objects.length + 1) + "\n0000000000 65535 f \n";
  for (const offset of offsets) body += String(offset).padStart(10, "0") + " 00000 n \n";
  body +=
    "trailer\n<< /Size " +
    String(objects.length + 1) +
    " /Root 1 0 R /Info " +
    String(infoId) +
    " 0 R >>\nstartxref\n" +
    String(xrefOffset) +
    "\n%%EOF\n";
  return new TextEncoder().encode(body).buffer;
}

const threePages = () =>
  buildPdf(
    ["Hello   page one", "", "Third page text"],
    "<< /Title (  Meta Title  ) /Author (Jane Doe) >>",
  );
const untitled = () => buildPdf(["Only page"], "<< /Producer (test) >>");

async function render(buffer: ArrayBuffer, url: string, maxPages?: number) {
  const outputDir = await mkdtemp(join(agentDir, "out-"));
  const options: PDFExtractOptions = { outputDir };
  if (maxPages !== undefined) options.maxPages = maxPages;
  const result = await extractPDFToMarkdown(buffer, url, options);
  const content = await readFile(result.outputPath, "utf8");
  return { ...result, outputPath: result.outputPath.slice(outputDir.length), content };
}

test("unpdf extraction renders metadata, page separators, and truncation", async (t) => {
  const outcomes = [
    await render(threePages(), "https://example.test/files/my_report-v2.pdf"),
    await render(threePages(), "https://example.test/a.pdf", 2),
    await render(threePages(), "https://example.test/a.pdf", Number.NaN),
    await render(untitled(), "https://arxiv.org/pdf/2401.12345"),
    await render(untitled(), "not a url"),
  ];
  t.assert.snapshot(outcomes);
});

test("PDFs with one title from different URLs are written to separate files", async () => {
  const outputDir = await mkdtemp(join(agentDir, "same-title-"));
  const extract = (text: string, url: string) =>
    extractPDFToMarkdown(buildPdf([text], "<< /Title (Annual Report) >>"), url, { outputDir });
  const first = await extract("First body", "https://one.test/report.pdf");
  const second = await extract("Second body", "https://two.test/report.pdf");
  const refreshed = await extract("First body updated", "https://one.test/report.pdf");
  assert.notEqual(first.outputPath, second.outputPath);
  assert.match(first.outputPath, /\/annual-report-[0-9a-f]{12}\.md$/);
  assert.equal(refreshed.outputPath, first.outputPath);
  assert.match(await readFile(first.outputPath, "utf8"), /First body updated/);
  assert.match(await readFile(second.outputPath, "utf8"), /Second body/);
});

test("pdf configuration normalizes configured limits and providers", async (t) => {
  const configs = [];
  for (const pdf of [
    {},
    {
      enabled: false,
      maxSizeMB: 500,
      maxPages: 3.7,
      provider: "unpdf",
      datalabMode: "accurate",
      datalabTimeoutMs: 999_999,
    },
    { maxSizeMB: -1, maxPages: 0, provider: "other", datalabMode: "other", datalabTimeoutMs: 0 },
    { maxSizeMB: 5, maxPages: "7", datalabTimeoutMs: 1500 },
  ]) {
    await saveWebSearchConfig({ pdf });
    configs.push(loadPDFConfig());
  }
  await saveWebSearchConfig({}, ["pdf"]);
  t.assert.snapshot(configs);
});

test("datalab extraction is preferred and falls back to unpdf on recoverable failures", async (t) => {
  process.env.DATALAB_API_KEY = "synthetic-datalab-key";
  const fetchFailure = { message: "" };
  globalThis.fetch = (url) =>
    settle(() => {
      const urlString = requestUrl(url);
      if (fetchFailure.message) throw new Error(fetchFailure.message);
      if (urlString.endsWith("/files/upload")) {
        return Response.json({
          file_id: 7,
          upload_url: "https://storage.test/put/abc",
          reference: "datalab://file-7",
        });
      }
      if (urlString.endsWith("/convert")) {
        return Response.json({ status: "complete", markdown: "# Converted", page_count: 9 });
      }
      if (urlString.endsWith("/files/7/confirm")) return Response.json({ file_id: 7 });
      return new Response(null, { status: 200 });
    });
  try {
    const converted = await render(threePages(), "https://example.test/doc.pdf");
    fetchFailure.message = "network down";
    const fallback = await render(untitled(), "https://example.test/fallback.pdf");
    fetchFailure.message = "Failed to parse upstream response";
    await assert.rejects(
      extractPDFToMarkdown(untitled(), "https://example.test/x.pdf", { outputDir: agentDir }),
      /Failed to parse upstream response/,
    );
    await saveWebSearchConfig({ pdf: { provider: "unpdf" } });
    fetchFailure.message = "datalab must not be called";
    const unpdfOnly = await render(untitled(), "https://example.test/unpdf.pdf");
    t.assert.snapshot({ converted, fallback, unpdfOnly });
  } finally {
    await saveWebSearchConfig({}, ["pdf"]);
    delete process.env.DATALAB_API_KEY;
  }
});
