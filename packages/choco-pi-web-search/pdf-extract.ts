import {
  getCachedWebSearchConfig,
  isConfigObject,
  type ConfigObject,
  type ConfigValue,
} from "./config-loader.ts";
import { writeFile, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { CredentialResolutionError } from "./credential-source.ts";
import { isStringValue, nonEmptyString } from "./value-guards.ts";
import {
  DEFAULT_DATALAB_TIMEOUT_MS,
  isDatalabApiAvailable,
  normalizeDatalabMode,
  extractPDFViaDatalab,
  type DatalabMode,
} from "./datalab-pdf-extract.ts";

export interface PDFExtractResult {
  title: string;
  pages: number;
  chars: number;
  outputPath: string;
}

export interface PDFExtractOptions {
  maxPages?: number;
  outputDir?: string;
  filename?: string;
  signal?: AbortSignal;
}

export type PDFProvider = "auto" | "datalab" | "unpdf";

export const PDF_PROVIDER_VALUES = new Set<PDFProvider>(["auto", "datalab", "unpdf"]);

export interface PDFConfig {
  enabled: boolean;
  maxSizeMB: number;
  maxPages: number;
  provider: PDFProvider;
  datalabMode: DatalabMode;
  datalabTimeoutMs: number;
}

export const DEFAULT_PDF_MAX_SIZE_MB = 20;
export const MAX_PDF_MAX_SIZE_MB = 50;
export const MAX_DATALAB_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_PAGES = 100;
const DEFAULT_OUTPUT_DIR = join(tmpdir(), "pi-web-pdf");

interface PromiseConstructorWithTry extends PromiseConstructor {
  try?: (...args: never[]) => Promise<never>;
}

function isNumber(value: ConfigValue | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function descriptorString(descriptor: PropertyDescriptor | undefined): string | undefined {
  return isStringValue(descriptor?.value) ? descriptor.value : undefined;
}

function positiveFiniteNumber(value: ConfigValue | undefined): number | undefined {
  return isNumber(value) && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isPdfProvider(value: ConfigValue | undefined): value is PDFProvider {
  return value === "auto" || value === "datalab" || value === "unpdf";
}

function isDatalabMode(value: ConfigValue | undefined): value is DatalabMode {
  return value === "fast" || value === "balanced" || value === "accurate";
}

export function loadPDFConfig(): PDFConfig {
  const root: ConfigObject = getCachedWebSearchConfig();
  const pdf: ConfigObject = isConfigObject(root.pdf) ? root.pdf : {};
  const maxSizeMB = positiveFiniteNumber(pdf.maxSizeMB);
  const maxPages = positiveFiniteNumber(pdf.maxPages);
  const datalabTimeoutMs = positiveFiniteNumber(pdf.datalabTimeoutMs);
  return {
    enabled: pdf.enabled !== false,
    maxSizeMB:
      maxSizeMB === undefined ? DEFAULT_PDF_MAX_SIZE_MB : Math.min(maxSizeMB, MAX_PDF_MAX_SIZE_MB),
    maxPages: maxPages === undefined ? DEFAULT_MAX_PAGES : Math.max(1, Math.floor(maxPages)),
    provider: isPdfProvider(pdf.provider) ? pdf.provider : "auto",
    datalabMode: isDatalabMode(pdf.datalabMode)
      ? pdf.datalabMode
      : normalizeDatalabMode(process.env.DATALAB_MODE),
    datalabTimeoutMs:
      datalabTimeoutMs === undefined
        ? DEFAULT_DATALAB_TIMEOUT_MS
        : Math.min(datalabTimeoutMs, MAX_DATALAB_TIMEOUT_MS),
  };
}

async function getUnpdf() {
  // SAFETY: promise.try's shim adds only this optional static method to the global Promise constructor.
  const promiseConstructor = Promise as PromiseConstructorWithTry;
  if (Object.prototype.toString.call(promiseConstructor.try) !== "[object Function]") {
    const { default: promiseTry } = await import("promise.try");
    promiseTry.shim();
  }

  const [unpdf, pdfjs] = await Promise.all([import("unpdf"), import("unpdf/pdfjs")]);
  return { getDocumentProxy: unpdf.getDocumentProxy, VerbosityLevel: pdfjs.VerbosityLevel };
}

type MarkdownResultInput = Parameters<typeof writeMarkdownResult>[0];
type PdfMarkdownBody = Omit<MarkdownResultInput, "outputDir" | "filename" | "url">;
type PdfDocument = Awaited<ReturnType<Awaited<ReturnType<typeof getUnpdf>>["getDocumentProxy"]>>;

function effectiveMaxPages(requested: number | undefined, configured: number): number {
  if (requested === undefined) return configured;
  return Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : DEFAULT_MAX_PAGES;
}

async function extractDatalabBody(
  buffer: ArrayBuffer,
  pdfConfig: PDFConfig,
  maxPages: number,
  title: string,
  signal: AbortSignal | undefined,
): Promise<PdfMarkdownBody | undefined> {
  if (pdfConfig.provider === "unpdf") return undefined;
  try {
    if (!isDatalabApiAvailable()) return undefined;
    const datalabOptions: Parameters<typeof extractPDFViaDatalab>[1] = {
      maxPages,
      title,
      mode: pdfConfig.datalabMode,
      timeoutMs: pdfConfig.datalabTimeoutMs,
    };
    if (signal) datalabOptions.signal = signal;
    const converted = await extractPDFViaDatalab(buffer, datalabOptions);
    return { markdownBody: converted.markdown, title, pages: converted.pages };
  } catch (cause) {
    if (shouldRethrowExtractionError(cause, signal)) throw cause;
    return undefined;
  }
}

type PdfMetadataInfo = Awaited<ReturnType<PdfDocument["getMetadata"]>>["info"];

function metadataString(info: PdfMetadataInfo | undefined, key: string): string | undefined {
  return descriptorString(info ? Object.getOwnPropertyDescriptor(info, key) : undefined);
}

async function readPageTexts(
  pdf: PdfDocument,
  pageCount: number,
): Promise<Array<{ pageNum: number; text: string }>> {
  const pages: Array<{ pageNum: number; text: string }> = [];
  for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const text = textContent.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) pages.push({ pageNum, text });
  }
  return pages;
}

function joinPageTexts(pages: Array<{ pageNum: number; text: string }>): string {
  return pages
    .map((page, index) =>
      index === 0 ? page.text : `\n<!-- Page ${page.pageNum} -->\n\n${page.text}`,
    )
    .join("\n");
}

async function extractUnpdfBody(
  buffer: ArrayBuffer,
  maxPages: number,
  urlTitle: string,
): Promise<PdfMarkdownBody> {
  const { getDocumentProxy, VerbosityLevel } = await getUnpdf();
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    verbosity: VerbosityLevel.ERRORS,
  });
  const metadataInfo = (await pdf.getMetadata()).info;
  const metaTitle = metadataString(metadataInfo, "Title");
  const metaAuthor = metadataString(metadataInfo, "Author");
  const pagesToExtract = Math.min(pdf.numPages, maxPages);
  const pages = await readPageTexts(pdf, pagesToExtract);
  return {
    markdownBody: joinPageTexts(pages),
    title: nonEmptyString(metaTitle?.trim()) ?? urlTitle,
    pages: pdf.numPages,
    metaAuthor,
    truncated: pdf.numPages > maxPages,
    pagesToExtract,
  };
}

export async function extractPDFToMarkdown(
  buffer: ArrayBuffer,
  url: string,
  options: PDFExtractOptions = {},
): Promise<PDFExtractResult> {
  const { maxPages, outputDir = DEFAULT_OUTPUT_DIR, filename, signal } = options;
  const pdfConfig = loadPDFConfig();
  const safeMaxPages = effectiveMaxPages(maxPages, pdfConfig.maxPages);
  const urlTitle = extractTitleFromURL(url);
  const body =
    (await extractDatalabBody(buffer, pdfConfig, safeMaxPages, urlTitle, signal)) ??
    (await extractUnpdfBody(buffer, safeMaxPages, urlTitle));
  return writeMarkdownResult({ ...body, outputDir, filename, url });
}

async function writeMarkdownResult(options: {
  markdownBody: string;
  title: string;
  pages: number;
  outputDir: string;
  filename?: string;
  url: string;
  metaAuthor?: string;
  truncated?: boolean;
  pagesToExtract?: number;
}): Promise<PDFExtractResult> {
  const lines: string[] = [];
  lines.push(`# ${options.title}`);
  lines.push("");
  lines.push(`> Source: ${options.url}`);
  lines.push(
    `> Pages: ${options.pages}${options.truncated ? ` (extracted first ${options.pagesToExtract})` : ""}`,
  );
  if (options.metaAuthor) lines.push(`> Author: ${options.metaAuthor}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  if (options.markdownBody) lines.push(options.markdownBody);

  if (options.truncated) {
    lines.push("");
    lines.push("---");
    lines.push("");
    lines.push(
      `*[Truncated: Only first ${options.pagesToExtract} of ${options.pages} pages extracted]*`,
    );
  }

  const content = lines.join("\n");
  const outputFilename =
    nonEmptyString(options.filename) ?? sanitizeFilename(options.title) + ".md";
  const outputPath = join(options.outputDir, outputFilename);

  await mkdir(options.outputDir, { recursive: true });
  await writeFile(outputPath, content, "utf-8");

  return {
    title: options.title,
    pages: options.pages,
    chars: content.length,
    outputPath,
  };
}

function shouldRethrowExtractionError(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (cause instanceof CredentialResolutionError) return true;
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.startsWith("Failed to parse ");
}

function extractTitleFromURL(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;

    let filename = basename(pathname, ".pdf");

    if (urlObj.hostname.includes("arxiv.org")) {
      const match = /\/(?:pdf|abs)\/(\d+\.\d+)/.exec(pathname);
      if (match) {
        filename = `arxiv-${match[1]}`;
      }
    }

    filename = filename.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

    return filename || "document";
  } catch {
    return "document";
  }
}

function sanitizeFilename(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 100)
      .replace(/^-|-$/g, "") || "document"
  );
}

export function isPDF(url: string, contentType?: string): boolean {
  if (contentType?.includes("application/pdf")) {
    return true;
  }
  try {
    const urlObj = new URL(url);
    return urlObj.pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}
