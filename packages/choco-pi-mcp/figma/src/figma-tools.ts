import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  registerAuthConfigurator,
  runWithAuthRetry,
  type AuthConfiguratorOptions,
} from "../common/auth-config.ts";
import { jsonToolResult, textToolResult } from "../common/tool-result.ts";
import type { FigmaAssetKind, FigmaAssetType, FigmaExtractAssetsResult } from "./figma-assets.ts";
import type { FigmaClient } from "./figma-client.ts";
import {
  FigmaGetDesignContextParams,
  FigmaComponentImplementationHintsParams,
  FigmaExtractAssetsParams,
  FigmaFindCodeConnectMappingParams,
  FigmaGetFileParams,
  FigmaGetNodesParams,
  FigmaFindNodesParams,
  FigmaImplementationContextParams,
  FigmaProcessedNodeParams,
  FigmaProcessedNodeWithRenderParams,
  FigmaParseUrlParams,
  FigmaRenderNodesParams,
  FigmaSearchComponentsParams,
  FigmaSingleFileParams,
} from "./figma-schemas.ts";
import { toFigmaOutput } from "./figma-output-keys.ts";
import type { FigmaValue } from "./figma-values.ts";
import { hostParams } from "./schema-bridge.ts";

const DEFAULT_PROCESSED_MAX_CHARS = 20_000;
const DEFAULT_RAW_MAX_CHARS = 40_000;

interface ToolNodeParams {
  file_key: string;
  node_id?: string;
  depth?: number;
  include_hidden?: boolean;
  include_vectors?: boolean;
  include_component_internals?: boolean;
  render_image?: boolean;
  output_dir?: string;
  format?: "png" | "jpg" | "svg" | "pdf";
  scale?: number;
}

interface ToolImplementationParams extends ToolNodeParams {
  framework?: "react" | "html" | "vue" | "angular" | "react-native";
  styling?: "css" | "css-modules" | "styled-components" | "tailwind" | "inline";
  resolve_tokens?: boolean;
  include_code_snippets?: boolean;
}

const FIGMA_AUTH: AuthConfiguratorOptions = {
  service: "figma",
  displayName: "Figma",
  envName: "FIGMA_TOKEN",
  authPath: ["figma", "token"],
  commandName: "figma-auth",
  toolName: "figma_configure_auth",
  tokenUrl: "https://www.figma.com/settings/tokens",
  scopeInstructions: [
    "Enable File content/read access for the files, projects, or team you want pi to inspect.",
    "No write/admin scopes are required.",
  ],
};

function withFigmaAuth<T>(ctx: ExtensionContext, operation: () => Promise<T>): Promise<T> {
  return runWithAuthRetry(ctx, FIGMA_AUTH, operation);
}

type FigmaClientLoader = () => Promise<FigmaClient>;

let figmaClientModule: Promise<typeof import("./figma-client.ts")> | undefined;

function loadFigmaClientModule(): Promise<typeof import("./figma-client.ts")> {
  figmaClientModule ??= import("./figma-client.ts");
  return figmaClientModule;
}

function createFigmaClientLoader(): FigmaClientLoader {
  let client: FigmaClient | undefined;
  return async () => {
    if (client) return client;
    const { FigmaClient: FigmaClientClass } = await loadFigmaClientModule();
    client ??= new FigmaClientClass();
    return client;
  };
}

export function registerFigmaTools(pi: ExtensionAPI): void {
  const client = createFigmaClientLoader();
  registerAuthConfigurator(pi, FIGMA_AUTH);
  registerFigmaNavigationTools(pi, client);
  registerFigmaNodeInsightTools(pi, client);
  registerFigmaRawJsonTools(pi, client);
  registerFigmaLibraryTools(pi, client);
  registerFigmaAssetTools(pi, client);
  registerFigmaCodeConnectTools(pi, client);
}

function registerFigmaNavigationTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_parse_url",
    label: "Parse Figma URL",
    description: "Parse a Figma URL into file_key and node_id values for the other figma_* tools.",
    promptSnippet: "Parse Figma URLs into file key and node ID.",
    parameters: hostParams(FigmaParseUrlParams),
    async execute(_toolCallId, params) {
      const { parseFigmaUrl } = await loadFigmaClientModule();
      return jsonToolResult(toFigmaOutput(parseFigmaUrl(params.url)));
    },
  });

  pi.registerTool({
    name: "figma_get_design_context",
    label: "Get Figma design context",
    description:
      "Fetch compact LLM-ready Figma context. With node_id returns target node summary, ancestors/page, and sibling names; without node_id returns canvases and top-level frames only.",
    promptSnippet: "Explore compact Figma file and node structure.",
    promptGuidelines: [
      "Use figma_configure_auth only when Figma auth is missing, invalid, expired, or the user asks to update the token; never ask the user to paste tokens in chat.",
      "Use figma_parse_url, figma_render_nodes, and figma_explain_node or figma_get_node_summary as the default workflow.",
      "Use figma_get_implementation_context when translating a design into code.",
      "Do not call figma_get_nodes by default; use it only when raw Figma JSON is explicitly needed or when debugging the extension.",
      "Use figma_render_nodes when screenshots or visual assets are needed.",
    ],
    parameters: hostParams(FigmaGetDesignContextParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getDesignContext(params.file_key, params.node_id),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_find_nodes_by_name",
    label: "Find Figma nodes by name",
    description:
      "Search Figma layer/node names within a file or scoped subtree. Returns compact path-aware matches with result caps; prefer this before raw JSON exploration.",
    promptSnippet: "Find Figma nodes/layers by name before choosing a target frame.",
    parameters: hostParams(FigmaFindNodesParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).findNodesByName(params.file_key, findOptions(params)),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_find_nodes_by_text",
    label: "Find Figma nodes by text",
    description:
      "Search visible Figma text nodes within a file or scoped subtree and return compact path-aware matches with nearest parent context.",
    promptSnippet: "Find Figma nodes by visible text.",
    parameters: hostParams(FigmaFindNodesParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).findNodesByText(params.file_key, findOptions(params)),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function registerFigmaNodeInsightTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_get_node_summary",
    label: "Get Figma node summary",
    description:
      "Fetch a compact structured summary of a Figma node: dimensions, layout, spacing, styles, visible text, component properties, and shallow child hierarchy. Default depth is 2; hidden nodes, vectors, and component internals are omitted by default.",
    promptSnippet: "Get LLM-ready structured summaries of Figma frames/components.",
    parameters: hostParams(FigmaProcessedNodeParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getNodeSummary(params.file_key, params.node_id, processedOptions(params)),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_extract_text",
    label: "Extract Figma text",
    description:
      "Extract visible text nodes from a Figma node without raw JSON. Hidden text is excluded by default and results are capped for LLM readability.",
    promptSnippet: "Extract visible text from Figma designs.",
    parameters: hostParams(FigmaProcessedNodeParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).extractText(params.file_key, params.node_id, processedOptions(params)),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_explain_node",
    label: "Explain Figma node",
    description:
      "Explain a Figma node in human-readable Markdown using compact summary, visible text, shallow hierarchy, and optional rendered image asset. Primary tool for questions like 'Explain this component'.",
    promptSnippet: "Explain a Figma component/frame in Markdown without raw JSON.",
    parameters: hostParams(FigmaProcessedNodeWithRenderParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const assets = params.render_image
        ? await withFigmaAuth(ctx, () => renderAssets(client, ctx, params.node_id, params))
        : undefined;
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).explainNode(params.file_key, params.node_id, {
          ...processedOptions(params),
          assets,
        }),
      );
      return limitedTextToolResult(
        result,
        params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      );
    },
  });

  pi.registerTool({
    name: "figma_get_implementation_context",
    label: "Get Figma implementation context",
    description:
      "Return concise design-to-code context for a Figma node: purpose, sections, fields/buttons, measurements, typography, colors, spacing, CSS layout/responsive hints, accessibility hints, design tokens, assets, and optional framework starter snippets.",
    promptSnippet: "Get coding-ready Figma implementation context.",
    parameters: hostParams(FigmaImplementationContextParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const assets = params.render_image
        ? await withFigmaAuth(ctx, () => renderAssets(client, ctx, params.node_id, params))
        : undefined;
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getImplementationContext(params.file_key, params.node_id, {
          ...processedOptions(params),
          assets,
          ...implementationOptions(params),
        }),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function registerFigmaRawJsonTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_get_file",
    label: "Get Figma file",
    description:
      "Fetch a raw Figma file JSON document. Use only when raw Figma JSON is explicitly needed or when debugging the extension; prefer figma_get_node_summary, figma_explain_node, or figma_get_design_context.",
    promptSnippet: "Fetch raw Figma file JSON for debugging.",
    parameters: hostParams(FigmaGetFileParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getFile(params.file_key, params.depth),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_RAW_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_nodes",
    label: "Get Figma nodes",
    description:
      "Fetch raw Figma JSON for one or more nodes/frames/components by node ID. Use only when raw Figma JSON is explicitly needed or when debugging the extension; do not use by default.",
    promptSnippet: "Fetch raw Figma node JSON for debugging.",
    parameters: hostParams(FigmaGetNodesParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getNodes(params.file_key, params.node_ids),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_RAW_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_node_metadata",
    label: "Get Figma node metadata",
    description: "Fetch compact spatial/layout metadata for one or more Figma nodes.",
    promptSnippet: "Fetch compact Figma node metadata.",
    parameters: hostParams(FigmaGetNodesParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getNodeMetadata(params.file_key, params.node_ids),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function registerFigmaLibraryTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_get_styles",
    label: "Get Figma styles",
    description:
      "Fetch named styles from a Figma file, including colors, text, effects, and grids.",
    promptSnippet: "Fetch named Figma styles.",
    parameters: hostParams(FigmaSingleFileParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getStyles(params.file_key),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_variables",
    label: "Get Figma variables",
    description: "Fetch local Figma variables and collections for design tokens.",
    promptSnippet: "Fetch Figma variables and design tokens.",
    parameters: hostParams(FigmaSingleFileParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getVariables(params.file_key),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_components",
    label: "Get Figma components",
    description: "Fetch Figma component metadata for a file.",
    promptSnippet: "Fetch Figma component metadata.",
    parameters: hostParams(FigmaSingleFileParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getComponents(params.file_key),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_component_sets",
    label: "Get Figma component sets",
    description: "Fetch Figma component set metadata for a file.",
    promptSnippet: "Fetch Figma component-set metadata.",
    parameters: hostParams(FigmaSingleFileParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getComponentSets(params.file_key),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_search_components",
    label: "Search Figma components",
    description: "Search Figma components in a file by name or description.",
    promptSnippet: "Search Figma components.",
    parameters: hostParams(FigmaSearchComponentsParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).searchComponents(params.file_key, params.query),
      );
      return jsonToolResult(result, {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function registerFigmaAssetTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_render_nodes",
    label: "Render Figma nodes",
    description:
      "Render one or more Figma nodes to image URLs and optionally download them as local assets.",
    promptSnippet: "Render Figma nodes to images.",
    parameters: hostParams(FigmaRenderNodesParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).renderNodes(params.file_key, params.node_ids, {
          cwd: ctx.cwd,
          outputDir: params.output_dir,
          format: params.format,
          scale: params.scale,
          download: params.download,
        }),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_extract_assets",
    label: "Extract Figma assets",
    description:
      "Extract a compact asset manifest for a Figma subtree, including SVG/icon exports, node renders, image fills, node paths, hashes, sizes, and local file paths when downloaded.",
    promptSnippet: "Extract a Figma asset manifest.",
    parameters: hostParams(FigmaExtractAssetsParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).extractAssets(params.file_key, params.node_id, {
          depth: params.depth,
          assetTypes: params.asset_types?.map(toAssetType),
          outputDir: params.output_dir,
          includeHidden: params.include_hidden,
          maxAssets: params.max_assets,
          cwd: ctx.cwd,
        }),
      );
      return jsonToolResult(toExtractAssetsOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function registerFigmaCodeConnectTools(pi: ExtensionAPI, client: FigmaClientLoader): void {
  pi.registerTool({
    name: "figma_find_code_connect_mapping",
    label: "Find Figma Code Connect mapping",
    description:
      "Scan the local repo for Code Connect files, figma.connect calls, Figma URLs, node IDs, and component keys matching a target. No live Figma request is required.",
    promptSnippet: "Find local Figma component mappings.",
    parameters: hostParams(FigmaFindCodeConnectMappingParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await (
        await client()
      ).findCodeConnectMapping({
        fileKey: params.file_key,
        nodeId: params.node_id,
        componentKey: params.component_key,
        rootDir: params.root_dir,
        maxMatches: params.max_matches,
        cwd: ctx.cwd,
      });
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });

  pi.registerTool({
    name: "figma_get_component_implementation_hints",
    label: "Get Figma component implementation hints",
    description:
      "Combine Figma summary, implementation context, variants/properties, accessibility, token dependencies, assets, optional local Code Connect matches, and starter snippets into compact component implementation guidance.",
    promptSnippet: "Get Figma component implementation hints.",
    parameters: hostParams(FigmaComponentImplementationHintsParams),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await withFigmaAuth(ctx, async () =>
        (await client()).getComponentImplementationHints(params.file_key, params.node_id, {
          ...processedOptions(params),
          framework: params.framework,
          styling: params.styling,
          includeCodeConnect: params.include_code_connect,
          includeSnippet: params.include_snippet,
          rootDir: params.root_dir,
          cwd: ctx.cwd,
        }),
      );
      return jsonToolResult(toFigmaOutput(result), {
        maxChars: params.max_response_chars ?? DEFAULT_PROCESSED_MAX_CHARS,
      });
    },
  });
}

function processedOptions(params: ToolNodeParams) {
  return {
    depth: params.depth,
    includeHidden: params.include_hidden,
    includeVectors: params.include_vectors,
    includeComponentInternals: params.include_component_internals,
  };
}

function implementationOptions(params: ToolImplementationParams) {
  return {
    framework: params.framework,
    styling: params.styling,
    resolveTokens: params.resolve_tokens,
    includeCodeSnippets: params.include_code_snippets,
  };
}

function findOptions(
  params: ToolNodeParams & {
    query: string;
    exact?: boolean;
    case_sensitive?: boolean;
    max_results?: number;
  },
) {
  return {
    query: params.query,
    nodeId: params.node_id,
    exact: params.exact,
    caseSensitive: params.case_sensitive,
    maxResults: params.max_results,
    ...processedOptions(params),
  };
}

function toAssetType(value: "svg_icons" | "node_renders" | "image_fills"): FigmaAssetType {
  if (value === "svg_icons") return "svgIcons";
  if (value === "node_renders") return "nodeRenders";
  return "imageFills";
}

function toAssetTypeOutput(value: FigmaAssetType): "svg_icons" | "node_renders" | "image_fills" {
  if (value === "svgIcons") return "svg_icons";
  if (value === "nodeRenders") return "node_renders";
  return "image_fills";
}

function toAssetKindOutput(kind: FigmaAssetKind): "svg_icon" | "node_render" | "image_fill" {
  if (kind === "svgIcon") return "svg_icon";
  if (kind === "nodeRender") return "node_render";
  return "image_fill";
}

export function toExtractAssetsOutput(result: FigmaExtractAssetsResult): FigmaValue {
  return toFigmaOutput({
    ...result,
    assetTypes: result.assetTypes.map(toAssetTypeOutput),
    assets: result.assets.map((asset) => ({ ...asset, kind: toAssetKindOutput(asset.kind) })),
  });
}

async function renderAssets(
  client: FigmaClientLoader,
  ctx: ExtensionContext,
  nodeId: string,
  params: ToolNodeParams,
): Promise<Array<{ nodeId: string; url?: string | null; path?: string }>> {
  const rendered = await (
    await client()
  ).renderNodes(params.file_key, [nodeId], {
    cwd: ctx.cwd,
    outputDir: params.output_dir,
    format: params.format,
    scale: params.scale,
    download: true,
  });
  return Object.entries(rendered.images).map(([nodeId, url]) => ({
    nodeId,
    url,
    path: rendered.savedFiles.find((file) => file.nodeId === nodeId)?.path,
  }));
}

function limitedTextToolResult(text: string, maxChars: number) {
  const truncated = text.length > maxChars;
  const output = truncated
    ? `${text.slice(0, maxChars)}\n\n[truncated ${text.length - maxChars} characters; call figma_get_node_summary on a narrower child node]`
    : text;
  return textToolResult(output, { truncated, characters: text.length });
}
