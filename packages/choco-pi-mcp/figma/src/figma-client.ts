import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { readAuthToken } from "../common/auth.ts";
import { createTtlCache } from "../common/cache.ts";
import { createHttpClient, type HttpClient } from "../common/http-client.ts";
import { createRateLimiter, type RateLimiter } from "../common/rate-limiter.ts";
import {
  collectAssetCandidates,
  manifestEntryFromFile,
  manifestEntryFromUrl,
  safeFilename,
  type FigmaAssetCandidate,
  type FigmaAssetManifestEntry,
  type FigmaAssetType,
  type FigmaExtractAssetsResult,
} from "./figma-assets.ts";
import { findCodeConnectMapping, type CodeConnectScanResult } from "./code-connect.ts";
import {
  buildComponentImplementationHints,
  type FigmaComponentImplementationHints,
} from "./figma-component-hints.ts";
import {
  explainNode,
  extractVisibleText,
  getImplementationContext,
  summarizeNode,
  type FigmaImplementationContext,
  type FigmaImplementationContextOptions,
  type FigmaNodeSummary,
  type FigmaRenderedAsset,
  type FigmaSummarizerOptions,
  type FigmaTextExtractionResult,
} from "./figma-summarizer.ts";
import {
  findNodesByName,
  findNodesByText,
  type FigmaFindNodesOptions,
  type FigmaNodeSearchResult,
} from "./figma-search.ts";
import { buildFigmaTokenMap } from "./figma-tokens.ts";
import {
  asFigmaRecord,
  figmaString,
  isStringValue,
  type FigmaRecord,
  type FigmaValue,
} from "./figma-values.ts";

export interface FigmaClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
}

export interface RenderNodesOptions {
  format?: "png" | "jpg" | "svg" | "pdf";
  scale?: number;
  outputDir?: string;
  download?: boolean;
  cwd: string;
}

export interface FigmaGetNodesOptions {
  depth?: number;
}

export interface ParsedFigmaUrl extends FigmaRecord {
  fileKey: string;
  nodeId?: string;
}

export interface RenderNodesResult extends FigmaRecord {
  images: Record<string, string | null>;
  savedFiles: Array<{ nodeId: string; path: string }>;
}

export interface ExtractAssetsOptions {
  depth?: number;
  assetTypes?: FigmaAssetType[];
  outputDir?: string;
  includeHidden?: boolean;
  maxAssets?: number;
  cwd: string;
}

export interface ComponentHintsOptions extends FigmaImplementationContextOptions {
  includeCodeConnect?: boolean;
  includeSnippet?: boolean;
  rootDir?: string;
  cwd: string;
}

const DEFAULT_ASSET_TYPES = ["svgIcons", "nodeRenders", "imageFills"] as const;
const figmaCache = createTtlCache<FigmaValue>({
  defaultTtlMs: 5 * 60 * 1000,
  maxEntries: 100,
});

interface RenderedImageUrls {
  [nodeId: string]: string | null;
}

interface ImageFillUrls {
  [imageRef: string]: string;
}

function renderedImageUrls(value: FigmaValue): RenderedImageUrls {
  const urls: RenderedImageUrls = {};
  for (const [nodeId, url] of Object.entries(asFigmaRecord(value))) {
    if (url === null || isStringValue(url)) urls[nodeId] = url;
  }
  return urls;
}

function imageFillUrls(value: FigmaValue): ImageFillUrls {
  const urls: ImageFillUrls = {};
  for (const [imageRef, url] of Object.entries(asFigmaRecord(value))) {
    if (isStringValue(url)) urls[imageRef] = url;
  }
  return urls;
}

type RenderableAssetCandidate = FigmaAssetCandidate & { nodeId: string };
type ImageFillAssetCandidate = FigmaAssetCandidate & { imageRef: string };

interface AssetTarget {
  cwd: string;
  outputDir: string;
}

function renderableCandidates(
  assets: FigmaAssetCandidate[],
  kind: "svgIcon" | "nodeRender",
): RenderableAssetCandidate[] {
  return assets.filter(
    (asset): asset is RenderableAssetCandidate => asset.kind === kind && Boolean(asset.nodeId),
  );
}

function imageFillCandidates(assets: FigmaAssetCandidate[]): ImageFillAssetCandidate[] {
  return assets.filter(
    (asset): asset is ImageFillAssetCandidate =>
      asset.kind === "imageFill" && Boolean(asset.imageRef),
  );
}

function imageFillExtension(url: string): "webp" | "jpg" | "png" {
  if (url.includes(".webp")) return "webp";
  if (url.includes(".jpg") || url.includes(".jpeg")) return "jpg";
  return "png";
}

function extractAssetsMetadata(
  collected: ReturnType<typeof collectAssetCandidates>["metadata"],
  manifest: FigmaAssetManifestEntry[],
): FigmaExtractAssetsResult["metadata"] {
  const unresolvedFills = manifest.filter(
    (entry) => entry.kind === "imageFill" && !entry.url,
  ).length;
  return {
    truncated: collected.truncated,
    truncatedReasons: [
      ...collected.truncatedReasons,
      ...(unresolvedFills
        ? [`${unresolvedFills} image fill(s) could not be resolved to downloadable URLs.`]
        : []),
    ],
    nextSteps: [
      ...collected.nextSteps,
      "Use manifest node_path values to map downloaded files back to source Figma layers.",
    ],
  };
}

export class FigmaClient {
  private readonly http: HttpClient;
  private readonly limiter: RateLimiter;

  constructor(options: FigmaClientOptions = {}) {
    this.http = createHttpClient({
      baseUrl: options.baseUrl ?? "https://api.figma.com",
      timeoutMs: options.timeoutMs ?? 30_000,
      service: "Figma",
      headers: async () => ({ "X-Figma-Token": await readFigmaToken() }),
    });
    this.limiter = createRateLimiter({ minIntervalMs: 1_000 });
  }

  getFile(fileKey: string, depth?: number): Promise<FigmaValue> {
    const query = depth ? `?depth=${depth}` : "";
    return this.cached(`file:${fileKey}:${depth ?? "all"}`, () =>
      this.get(`/v1/files/${fileKey}${query}`),
    );
  }

  getNodes(
    fileKey: string,
    nodeIds: readonly string[],
    options: FigmaGetNodesOptions = {},
  ): Promise<FigmaValue> {
    const ids = normalizeNodeIds(nodeIds).join(",");
    const depth = options.depth ? clampInteger(options.depth, 1, 4) : undefined;
    const depthQuery = depth ? `&depth=${depth}` : "";
    return this.cached(`nodes:${fileKey}:${ids}:${depth ?? "all"}`, () =>
      this.get(`/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(ids)}${depthQuery}`),
    );
  }

  getStyles(fileKey: string): Promise<FigmaValue> {
    return this.cached(`styles:${fileKey}`, () => this.get(`/v1/files/${fileKey}/styles`));
  }

  getComponents(fileKey: string): Promise<FigmaValue> {
    return this.cached(`components:${fileKey}`, () => this.get(`/v1/files/${fileKey}/components`));
  }

  getComponentSets(fileKey: string): Promise<FigmaValue> {
    return this.cached(`componentSets:${fileKey}`, () =>
      this.get(`/v1/files/${fileKey}/component_sets`),
    );
  }

  getVariables(fileKey: string): Promise<FigmaValue> {
    return this.cached(`variables:${fileKey}`, () =>
      this.get(`/v1/files/${fileKey}/variables/local`),
    );
  }

  async searchComponents(fileKey: string, query: string): Promise<FigmaValue> {
    const response = await this.getComponents(fileKey);
    const components = getNestedArray(response, ["meta", "components"]);
    const needle = query.toLowerCase();
    return components.filter((component) => {
      const record = asFigmaRecord(component);
      return (
        figmaString(record.name ?? "")
          .toLowerCase()
          .includes(needle) ||
        figmaString(record.description ?? "")
          .toLowerCase()
          .includes(needle)
      );
    });
  }

  async getDesignContext(fileKey: string, nodeId?: string): Promise<FigmaValue> {
    if (nodeId) return this.getTargetDesignContext(fileKey, nodeId);

    const file = await this.getFile(fileKey, 2);
    const fileRecord = asRecord(file);
    return {
      file: {
        name: fileRecord.name,
        lastModified: fileRecord.lastModified,
        version: fileRecord.version,
      },
      document: {
        name: asRecord(fileRecord.document).name,
        children: collectTopLevelStructure(fileRecord.document),
      },
      metadata: {
        truncated: true,
        note: "Only canvases and top-level frames are returned by default. Pass node_id and use processed node tools for details.",
        nextSteps: [
          "Call figma_get_node_summary or figma_explain_node for a specific node.",
          "Use figma_get_file only for raw debugging.",
        ],
      },
    };
  }

  async getNodeSummary(
    fileKey: string,
    nodeId: string,
    options: FigmaSummarizerOptions = {},
  ): Promise<FigmaNodeSummary> {
    return summarizeNode(
      await this.getSingleNodeDocument(fileKey, nodeId, options.depth ?? 2),
      options,
    );
  }

  async extractText(
    fileKey: string,
    nodeId: string,
    options: FigmaSummarizerOptions = {},
  ): Promise<FigmaTextExtractionResult> {
    return extractVisibleText(
      await this.getSingleNodeDocument(fileKey, nodeId, options.depth ?? 2),
      options,
    );
  }

  async explainNode(
    fileKey: string,
    nodeId: string,
    options: FigmaSummarizerOptions & { assets?: FigmaRenderedAsset[] } = {},
  ): Promise<string> {
    return explainNode(
      await this.getSingleNodeDocument(fileKey, nodeId, options.depth ?? 2),
      options,
    );
  }

  async getImplementationContext(
    fileKey: string,
    nodeId: string,
    options: FigmaImplementationContextOptions = {},
  ): Promise<FigmaImplementationContext> {
    const document = await this.getSingleNodeDocument(fileKey, nodeId, options.depth ?? 2);
    if (options.resolveTokens === false) return getImplementationContext(document, options);
    try {
      const [styles, variables] = await Promise.all([
        this.getStyles(fileKey),
        this.getVariables(fileKey),
      ]);
      return getImplementationContext(document, {
        ...options,
        tokenMap: buildFigmaTokenMap(styles, variables),
      });
    } catch {
      return getImplementationContext(document, options);
    }
  }

  async findNodesByName(
    fileKey: string,
    params: FigmaFindNodesOptions & { nodeId?: string },
  ): Promise<FigmaNodeSearchResult> {
    const document = await this.getSearchRoot(fileKey, params);
    const result = findNodesByName(document, params);
    if (!params.nodeId) {
      result.metadata.nextSteps.unshift(
        "Full-file search is depth-limited; pass node_id from figma_get_design_context to search a specific frame more precisely.",
      );
    }
    return result;
  }

  async findNodesByText(
    fileKey: string,
    params: FigmaFindNodesOptions & { nodeId?: string },
  ): Promise<FigmaNodeSearchResult> {
    const document = await this.getSearchRoot(fileKey, params);
    const result = findNodesByText(document, params);
    if (!params.nodeId) {
      result.metadata.nextSteps.unshift(
        "Full-file search is depth-limited; pass node_id from figma_get_design_context to search a specific frame more precisely.",
      );
    }
    return result;
  }

  async getNodeMetadata(fileKey: string, nodeIds: readonly string[]): Promise<FigmaValue> {
    const response = await this.getNodes(fileKey, nodeIds, { depth: 2 });
    const nodes = asRecord(response).nodes;
    return Object.entries(asRecord(nodes)).map(([id, value]) => {
      const document = asRecord(asRecord(value).document);
      return {
        id,
        name: document.name,
        type: document.type,
        boundingBox: document.absoluteBoundingBox,
        constraints: document.constraints,
        layout: {
          layoutMode: document.layoutMode,
          itemSpacing: document.itemSpacing,
          paddingLeft: document.paddingLeft,
          paddingRight: document.paddingRight,
          paddingTop: document.paddingTop,
          paddingBottom: document.paddingBottom,
          primaryAxisAlignItems: document.primaryAxisAlignItems,
          counterAxisAlignItems: document.counterAxisAlignItems,
        },
        cornerRadius: document.cornerRadius,
        opacity: document.opacity,
        effects: document.effects ?? [],
        fills: document.fills ?? [],
        strokes: document.strokes ?? [],
        strokeWeight: document.strokeWeight,
        children: getNestedArray(document, ["children"]).map((child) => {
          const childRecord = asRecord(child);
          return {
            id: childRecord.id,
            name: childRecord.name,
            type: childRecord.type,
            boundingBox: childRecord.absoluteBoundingBox,
            visible: childRecord.visible ?? true,
          };
        }),
      };
    });
  }

  async renderNodes(
    fileKey: string,
    nodeIds: readonly string[],
    options: RenderNodesOptions,
  ): Promise<RenderNodesResult> {
    const ids = normalizeNodeIds(nodeIds).join(",");
    const format = options.format ?? "png";
    const scale = options.scale ?? 2;
    const response = asFigmaRecord(
      await this.get(
        `/v1/images/${fileKey}?ids=${encodeURIComponent(ids)}&format=${format}&scale=${scale}`,
      ),
    );
    if (response.err) throw new Error(figmaString(response.err));

    const images = renderedImageUrls(response.images);
    const savedFiles: Array<{ nodeId: string; path: string }> = [];
    if (options.download ?? true) {
      const outputDir = await resolveOutputDir(options.cwd, options.outputDir);
      await mkdir(outputDir, { recursive: true });
      for (const [nodeId, url] of Object.entries(images)) {
        if (!url) continue;
        const extension = format === "jpg" ? "jpg" : format;
        const safeNodeId = nodeId.replace(/[^a-z0-9_-]/gi, "_");
        const outputPath = resolve(outputDir, `${fileKey}_${safeNodeId}.${extension}`);
        const bytes = await this.http.download(url);
        await writeFile(outputPath, Buffer.from(bytes));
        savedFiles.push({ nodeId, path: outputPath });
      }
    }

    return { images, savedFiles };
  }

  async getImageFills(fileKey: string): Promise<Record<string, string>> {
    const images = await this.cached(`imageFills:${fileKey}`, async () => {
      const response = await this.get(`/v1/files/${fileKey}/images`);
      return asFigmaRecord(asFigmaRecord(response).meta).images ?? {};
    });
    return imageFillUrls(images);
  }

  private async renderedManifestEntries(
    fileKey: string,
    candidates: RenderableAssetCandidate[],
    format: "svg" | "png",
    target: AssetTarget,
  ): Promise<FigmaAssetManifestEntry[]> {
    if (!candidates.length) return [];
    const rendered = await this.renderNodes(
      fileKey,
      candidates.map((asset) => asset.nodeId),
      { cwd: target.cwd, outputDir: target.outputDir, format, download: true },
    );
    const entries: FigmaAssetManifestEntry[] = [];
    for (const candidate of candidates) {
      const file = rendered.savedFiles.find((saved) => saved.nodeId === candidate.nodeId);
      const url = rendered.images[candidate.nodeId];
      entries.push(
        file
          ? await manifestEntryFromFile(candidate, file.path, url, format)
          : manifestEntryFromUrl(candidate, url, format),
      );
    }
    return entries;
  }

  private async imageFillManifestEntries(
    fileKey: string,
    candidates: ImageFillAssetCandidate[],
    outputDir: string,
  ): Promise<FigmaAssetManifestEntry[]> {
    if (!candidates.length) return [];
    const images = await this.getImageFills(fileKey);
    const entries: FigmaAssetManifestEntry[] = [];
    for (const candidate of candidates) {
      const url = images[candidate.imageRef];
      if (!url) {
        entries.push(manifestEntryFromUrl(candidate, null, "unknown"));
        continue;
      }
      const bytes = await this.http.download(url);
      const extension = imageFillExtension(url);
      const outputPath = resolve(
        outputDir,
        `${safeFilename(candidate.suggestedName.replace(/\.[^.]+$/, ""))}-${safeFilename(candidate.imageRef).slice(0, 12)}.${extension}`,
      );
      await writeFile(outputPath, Buffer.from(bytes));
      entries.push(await manifestEntryFromFile(candidate, outputPath, url, extension));
    }
    return entries;
  }

  async extractAssets(
    fileKey: string,
    nodeId: string,
    options: ExtractAssetsOptions,
  ): Promise<FigmaExtractAssetsResult> {
    const document = await this.getSingleNodeDocument(fileKey, nodeId, options.depth ?? 3);
    const assetTypes = options.assetTypes?.length ? options.assetTypes : [...DEFAULT_ASSET_TYPES];
    const collected = collectAssetCandidates(document, {
      assetTypes,
      includeHidden: options.includeHidden,
      maxAssets: options.maxAssets,
    });
    const outputDir = await resolveOutputDir(options.cwd, options.outputDir);
    await mkdir(outputDir, { recursive: true });
    const target: AssetTarget = { cwd: options.cwd, outputDir };
    const manifest: FigmaAssetManifestEntry[] = [
      ...(await this.renderedManifestEntries(
        fileKey,
        renderableCandidates(collected.assets, "svgIcon"),
        "svg",
        target,
      )),
      ...(await this.renderedManifestEntries(
        fileKey,
        renderableCandidates(collected.assets, "nodeRender"),
        "png",
        target,
      )),
      ...(await this.imageFillManifestEntries(
        fileKey,
        imageFillCandidates(collected.assets),
        outputDir,
      )),
    ];
    return {
      nodeId: normalizeNodeId(nodeId),
      assetTypes,
      assets: manifest,
      metadata: extractAssetsMetadata(collected.metadata, manifest),
    };
  }

  findCodeConnectMapping(options: {
    fileKey: string;
    nodeId?: string;
    componentKey?: string;
    rootDir?: string;
    maxMatches?: number;
    cwd: string;
  }): Promise<CodeConnectScanResult> {
    return findCodeConnectMapping(options);
  }

  async getComponentImplementationHints(
    fileKey: string,
    nodeId: string,
    options: ComponentHintsOptions,
  ): Promise<FigmaComponentImplementationHints> {
    const summary = await this.getNodeSummary(fileKey, nodeId, options);
    const implementation = await this.getImplementationContext(fileKey, nodeId, {
      ...options,
      includeCodeSnippets: options.includeSnippet ?? options.includeCodeSnippets,
    });
    const codeConnect =
      options.includeCodeConnect === false
        ? undefined
        : await this.findCodeConnectMapping({
            fileKey,
            nodeId,
            rootDir: options.rootDir,
            cwd: options.cwd,
          });
    return buildComponentImplementationHints(
      summary,
      implementation,
      {
        framework: options.framework,
        styling: options.styling,
        includeSnippet: options.includeSnippet ?? options.includeCodeSnippets,
        includeCodeConnect: options.includeCodeConnect !== false,
      },
      codeConnect,
    );
  }

  private get(path: string): Promise<FigmaValue> {
    return this.limiter.schedule(() => this.http.get(path));
  }

  private async getTargetDesignContext(fileKey: string, nodeId: string): Promise<FigmaValue> {
    const [file, targetSummary] = await Promise.all([
      this.getFile(fileKey, 2),
      this.getNodeSummary(fileKey, nodeId, { depth: 2 }),
    ]);
    const fileRecord = asRecord(file);
    const normalizedNodeId = normalizeNodeId(nodeId);
    const shallowStructure = collectTopLevelStructure(fileRecord.document);
    const targetLocation = findShallowLocation(fileRecord.document, normalizedNodeId);

    return {
      file: {
        name: fileRecord.name,
        lastModified: fileRecord.lastModified,
        version: fileRecord.version,
      },
      targetNode: targetSummary,
      location: targetLocation ?? {
        targetNodeId: normalizedNodeId,
        note: "Target node is not present in the shallow file tree, so ancestors/siblings are unavailable without raw debugging.",
      },
      document: {
        name: asRecord(fileRecord.document).name,
        children: shallowStructure,
      },
      metadata: {
        truncated: targetSummary.metadata?.truncated ?? true,
        note: "Design context is compact: target summary plus shallow file structure only.",
        nextSteps: targetSummary.metadata?.nextSteps?.length
          ? targetSummary.metadata.nextSteps
          : [
              "Call figma_explain_node for a human-readable explanation.",
              "Call figma_get_implementation_context for coding details.",
            ],
      },
    };
  }

  private async getSingleNodeDocument(
    fileKey: string,
    nodeId: string,
    depth: number,
  ): Promise<FigmaValue> {
    const normalizedNodeId = normalizeNodeId(nodeId);
    const response = await this.getNodes(fileKey, [normalizedNodeId], { depth });
    const document = asRecord(asRecord(asRecord(response).nodes)[normalizedNodeId]).document;
    if (!document)
      throw new Error(`Figma node ${normalizedNodeId} was not found in file ${fileKey}.`);
    return document;
  }

  private async getSearchRoot(
    fileKey: string,
    params: FigmaFindNodesOptions & { nodeId?: string },
  ): Promise<FigmaValue> {
    const depth = params.depth ? clampInteger(params.depth, 1, 4) : 4;
    if (params.nodeId) return this.getSingleNodeDocument(fileKey, params.nodeId, depth);
    const file = await this.getFile(fileKey, depth);
    return asRecord(file).document;
  }

  private cached(key: string, load: () => Promise<FigmaValue>): Promise<FigmaValue> {
    return figmaCache.getOrSet(key, load);
  }
}

export function readFigmaToken(): Promise<string> {
  return readAuthToken({ envName: "FIGMA_TOKEN", authPath: ["figma", "token"] });
}

export function parseFigmaUrl(url: string): ParsedFigmaUrl {
  const parsed = new URL(url);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const fileKey = parts[1];
  if (!fileKey || !["design", "file", "proto"].includes(parts[0] ?? "")) {
    throw new Error("Expected a Figma URL like https://www.figma.com/design/<file_key>/...");
  }
  const nodeId = parsed.searchParams.get("node-id") ?? undefined;
  return { fileKey, nodeId: nodeId ? normalizeNodeId(nodeId) : undefined };
}

export function normalizeNodeId(nodeId: string): string {
  return nodeId.replace(/-/g, ":");
}

export function normalizeNodeIds(nodeIds: readonly string[]): string[] {
  return nodeIds.map(normalizeNodeId);
}

async function resolveOutputDir(cwd: string, outputDir?: string): Promise<string> {
  if (!outputDir) return mkdtemp(join(tmpdir(), "pi-figma-assets-"));
  return isAbsolute(outputDir) ? outputDir : resolve(cwd, outputDir);
}

function asRecord(value: FigmaValue): FigmaRecord {
  return asFigmaRecord(value);
}

function getChildren(value: FigmaValue): FigmaValue[] {
  const children = asRecord(value).children;
  return Array.isArray(children) ? children : [];
}

function getNestedArray(value: FigmaValue, path: readonly string[]): FigmaValue[] {
  let current = value;
  for (const segment of path) current = asRecord(current)[segment];
  return Array.isArray(current) ? current : [];
}

function collectTopLevelStructure(value: FigmaValue): Array<{
  id: FigmaValue;
  name: FigmaValue;
  type: FigmaValue;
  children?: Array<{ id: FigmaValue; name: FigmaValue; type: FigmaValue }>;
}> {
  const document = asRecord(value);
  return getChildren(document).map((page) => {
    const pageRecord = asRecord(page);
    return {
      id: pageRecord.id,
      name: pageRecord.name,
      type: pageRecord.type,
      children: getChildren(pageRecord)
        .slice(0, 100)
        .map((child) => {
          const childRecord = asRecord(child);
          return { id: childRecord.id, name: childRecord.name, type: childRecord.type };
        }),
    };
  });
}

function findShallowLocation(value: FigmaValue, nodeId: string): FigmaValue {
  for (const page of getChildren(value)) {
    const pageRecord = asRecord(page);
    const pageChildren = getChildren(pageRecord);
    for (const child of pageChildren) {
      const childRecord = asRecord(child);
      if (childRecord.id === nodeId) {
        return {
          page: { id: pageRecord.id, name: pageRecord.name, type: pageRecord.type },
          ancestors: [{ id: pageRecord.id, name: pageRecord.name, type: pageRecord.type }],
          siblingNames: pageChildren
            .filter((sibling) => asRecord(sibling).id !== nodeId)
            .slice(0, 100)
            .map((sibling) => asRecord(sibling).name),
        };
      }
    }
  }
  return null;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
