import assert from "node:assert/strict";
import test from "node:test";
import {
  createToolSearchIndex,
  describeIndexedNamespace,
  describeIndexedTool,
  formatToolUsageSignature,
  searchToolIndex,
  selectToolsWithinBudget,
  toCodemodeIdentifier,
  type ToolSearchEntry,
  type ToolSearchNamespace,
} from "../src/tool-search-index.ts";

test("BM25 ranks rare IDF tokens above frequent tokens and prefers full query coverage", () => {
  const entries: ToolSearchEntry[] = [
    { name: "tool_a", description: "List repository branches" },
    { name: "tool_b", description: "List pull requests" },
    { name: "tool_c", description: "List team members" },
    { name: "tool_d", description: "List deployment environments" },
    { name: "tool_e", description: "List project milestones" },
    { name: "tool_f", description: "Configure webhook delivery" },
    { name: "tool_g", description: "List webhook endpoints" },
  ];
  const index = createToolSearchIndex(entries);
  const matches = searchToolIndex(index, "list webhook", { limit: 7 });
  assert.equal(matches[0]?.name, "tool_g");
  assert.equal(matches[1]?.name, "tool_f");
  assert.ok((matches[1]?.score ?? 0) > (matches[2]?.score ?? 0));
});

test("BM25 applies full-local-name bonus and exact-name priority", () => {
  const index = createToolSearchIndex([
    {
      name: "mcp__peekaboo__list",
      description: "List running peekaboo app windows and controls",
    },
    {
      name: "mcp__peekaboo__app",
      description: "Inspect or focus an application window",
    },
    {
      name: "mcp__slack__thread_read",
      description: "Read messages in a thread",
    },
    {
      name: "mcp__slack__history",
      description: "Read thread_read archived logs and thread read snapshots",
    },
  ]);
  const appMatches = searchToolIndex(index, "peekaboo app");
  assert.equal(appMatches[0]?.name, "mcp__peekaboo__app");

  const exactMatches = searchToolIndex(index, "thread_read");
  assert.equal(exactMatches[0]?.name, "mcp__slack__thread_read");
});

test("BM25 field weights rank name > description/guidelines > schema > namespace", () => {
  const index = createToolSearchIndex([
    {
      name: "alpha_service",
      description: "General account operation",
      namespace: {
        name: "billing",
        description: "Manage invoice ledgers",
      },
    },
    {
      name: "beta_service",
      description: "General account operation",
      parameters: {
        type: "object",
        properties: {
          invoice_id: { type: "string", description: "Target invoice identifier" },
        },
      },
    },
    {
      name: "gamma_service",
      description: "General account operation",
      promptGuidelines: ["Always verify the invoice total before submitting."],
    },
    {
      name: "delta_invoice_sync",
      description: "General account operation",
    },
  ]);
  const matches = searchToolIndex(index, "invoice", { limit: 10 });
  assert.deepEqual(
    matches.map((match) => match.name),
    ["delta_invoice_sync", "gamma_service", "beta_service", "alpha_service"],
  );
});

test("BM25 length normalization favors concise descriptions and breaks ties deterministically", () => {
  const longFiller = Array.from({ length: 40 }, (_, i) => `context${i}`).join(" ");
  const index = createToolSearchIndex([
    { name: "deploy_verbose", description: `Deploy service ${longFiller}` },
    { name: "deploy_concise", description: "Deploy service" },
    { name: "zeta_worker", description: "Process background queue" },
    { name: "alpha_worker", description: "Process background queue" },
  ]);
  const deployMatches = searchToolIndex(index, "deploy");
  assert.equal(deployMatches[0]?.name, "deploy_concise");
  assert.equal(deployMatches[1]?.name, "deploy_verbose");
  assert.ok((deployMatches[0]?.score ?? 0) > (deployMatches[1]?.score ?? 0));

  const tieMatches = searchToolIndex(index, "background queue");
  assert.deepEqual(
    tieMatches.map((match) => match.name),
    ["alpha_worker", "zeta_worker"],
  );
});

test("tokenization splits camelCase, acronyms, snake_case, kebab-case, and stems plurals", () => {
  const index = createToolSearchIndex([
    { name: "parseHTMLDocument", description: "Extract headings from markup" },
    { name: "dev-radius", description: "Compute bounding circle" },
    { name: "issue_tracker", description: "Search open issues and batches" },
  ]);
  assert.equal(searchToolIndex(index, "html document")[0]?.name, "parseHTMLDocument");
  assert.equal(searchToolIndex(index, "dev_radius")[0]?.name, "dev-radius");
  assert.equal(searchToolIndex(index, "issue batch")[0]?.name, "issue_tracker");
});

test("Intl.Segmenter tokenizes CJK and non-ASCII queries without spaces", () => {
  const index = createToolSearchIndex([
    { name: "notes_ja", description: "会議の議事録を検索して要約するツール" },
    { name: "ticket_zh", description: "创建客户工单并分配给值班工程师" },
    { name: "resume_fr", description: "Analyser un résumé technique détaillé" },
  ]);
  assert.equal(searchToolIndex(index, "議事録")[0]?.name, "notes_ja");
  assert.equal(searchToolIndex(index, "客户工单")[0]?.name, "ticket_zh");
  assert.equal(searchToolIndex(index, "résumé")[0]?.name, "resume_fr");
});

test("recursive $ref JSON Schema extraction indexes nested fields and survives circular $ref", () => {
  const cyclicSchema = {
    type: "object",
    $defs: {
      Node: {
        type: "object",
        description: "Hierarchical taxonomy node",
        properties: {
          slug: { type: "string", description: "Unique taxonomy slug" },
          kind: { enum: ["category", "tag"] },
          version: { const: "v2alpha" },
          children: { type: "array", items: { $ref: "#/$defs/Node" } },
          parent: { $ref: "#" },
        },
      },
      "Slash/Key~Name": {
        type: "object",
        properties: {
          escaped_token: { type: "string", description: "Pointer unescaped field" },
        },
      },
    },
    properties: {
      root: { $ref: "#/$defs/Node" },
      escaped: { $ref: "#/$defs/Slash~1Key~0Name" },
      remote: { $ref: "https://example.com/ignored.json" },
      broken: { $ref: "#/$defs/%ZZ" },
      choice: {
        oneOf: [
          { type: "object", properties: { webhook_secret: { type: "string" } } },
          { allOf: [{ type: "object", description: "Composite audit payload" }] },
        ],
      },
    },
  };
  const index = createToolSearchIndex([
    { name: "taxonomy_sync", description: "Synchronize tree", parameters: cyclicSchema },
    { name: "unrelated_tool", description: "Ping health check" },
  ]);
  assert.equal(searchToolIndex(index, "taxonomy slug")[0]?.name, "taxonomy_sync");
  assert.equal(searchToolIndex(index, "v2alpha")[0]?.name, "taxonomy_sync");
  assert.equal(searchToolIndex(index, "category")[0]?.name, "taxonomy_sync");
  assert.equal(searchToolIndex(index, "escaped_token")[0]?.name, "taxonomy_sync");
  assert.equal(searchToolIndex(index, "webhook_secret")[0]?.name, "taxonomy_sync");
  assert.equal(searchToolIndex(index, "composite audit")[0]?.name, "taxonomy_sync");
});

test("namespace metadata indexing and case-insensitive alias filtering", () => {
  const figmaNs: ToolSearchNamespace = {
    name: "figma",
    aliases: ["design-system", "ui_kit"],
    description: "Inspect Figma frames and tokens",
    instructions: "Always pass file_key from figma_parse_url first.",
  };
  const githubNs: ToolSearchNamespace = {
    name: "github",
    aliases: ["gh"],
    description: "Manage GitHub issues and pull requests",
  };
  const index = createToolSearchIndex([
    { name: "figma_get_styles", description: "Fetch styles", namespace: figmaNs },
    { name: "gh_get_styles", description: "Fetch repository CSS styles", namespace: githubNs },
  ]);

  const byInstruction = searchToolIndex(index, "file_key");
  assert.equal(byInstruction[0]?.name, "figma_get_styles");
  assert.equal(byInstruction[0]?.namespace, "figma");

  const filteredByAlias = searchToolIndex(index, "styles", { namespace: "DESIGN_SYSTEM" });
  assert.deepEqual(
    filteredByAlias.map((match) => match.name),
    ["figma_get_styles"],
  );

  const filteredByGh = searchToolIndex(index, "styles", { namespace: "GH" });
  assert.deepEqual(
    filteredByGh.map((match) => match.name),
    ["gh_get_styles"],
  );

  assert.deepEqual(searchToolIndex(index, "styles", { namespace: "unknown" }), []);
});

test("namespace filter ranks members by their own text, not the shared namespace text", () => {
  const browserNs: ToolSearchNamespace = {
    name: "browser",
    aliases: ["web"],
    description: "Automate pages and take a screenshot of any viewport",
    instructions: "Call navigate before a screenshot.",
  };
  const index = createToolSearchIndex([
    { name: "browser_click", description: "Click an element", namespace: browserNs },
    { name: "browser_navigate", description: "Open a URL", namespace: browserNs },
    { name: "browser_capture", description: "Capture a screenshot image", namespace: browserNs },
    { name: "desktop_grab", description: "Grab a desktop region" },
  ]);

  for (const namespace of ["browser", "WEB"]) {
    assert.deepEqual(
      searchToolIndex(index, "screenshot", { namespace }).map((match) => match.name),
      ["browser_capture"],
    );
    assert.deepEqual(searchToolIndex(index, "automate viewport", { namespace }), []);
  }

  const unfiltered = searchToolIndex(index, "screenshot").map((match) => match.name);
  assert.equal(unfiltered[0], "browser_capture");
  assert.deepEqual([...unfiltered].sort(), [
    "browser_capture",
    "browser_click",
    "browser_navigate",
  ]);
  assert.deepEqual(
    searchToolIndex(index, "automate viewport")
      .map((match) => match.name)
      .sort(),
    ["browser_capture", "browser_click", "browser_navigate"],
  );
});

test("searchToolIndex handles empty queries, invalid limits, and empty index", () => {
  const emptyIndex = createToolSearchIndex([]);
  assert.deepEqual(searchToolIndex(emptyIndex, "anything"), []);

  const index = createToolSearchIndex([{ name: "ping", description: "Check liveness" }]);
  assert.deepEqual(searchToolIndex(index, ""), []);
  assert.deepEqual(searchToolIndex(index, "   "), []);
  assert.deepEqual(searchToolIndex(index, "the and of"), []);
  assert.deepEqual(searchToolIndex(index, "ping", { limit: 0 }), []);
  assert.deepEqual(searchToolIndex(index, "ping", { limit: -3 }), []);
  assert.deepEqual(searchToolIndex(index, "ping", { limit: Number.NaN }), []);
});

test("describeIndexedTool resolves exact names and codemode identifiers", () => {
  const ns: ToolSearchNamespace = { name: "dev-tools", aliases: ["devtools"] };
  const parameters = {
    type: "object",
    properties: {
      target: { type: "string" },
      mode: { enum: ["fast", "deep"] },
    },
    required: ["target"],
  };
  const outputSchema = { type: "object", properties: { ok: { type: "boolean" } } };
  const index = createToolSearchIndex([
    {
      name: "dev-radius",
      description: "Measure layout radius",
      parameters,
      outputSchema,
      promptGuidelines: ["Prefer fast mode for large trees."],
      namespace: ns,
    },
  ]);

  const byName = describeIndexedTool(index, "dev-radius");
  const byIdentifier = describeIndexedTool(index, "dev_radius");
  assert.deepEqual(byIdentifier, byName);
  assert.deepEqual(byName, {
    name: "dev-radius",
    identifier: "dev_radius",
    description: "Measure layout radius",
    parameters,
    output_schema: outputSchema,
    prompt_guidelines: ["Prefer fast mode for large trees."],
    namespace: "dev-tools",
    usage: 'tools["dev-radius"]({ target, mode?:"fast"|"deep" })',
  });
  assert.equal(describeIndexedTool(index, "nonexistent"), undefined);
});

test("describeIndexedNamespace matches name or alias case-insensitively", () => {
  const index = createToolSearchIndex([
    {
      name: "mcp__docs__search",
      description: "Search docs",
      namespace: {
        name: "docs-server",
        aliases: ["documentation"],
        description: "Documentation search",
        instructions: "Cite document paths.",
      },
    },
    {
      name: "mcp__docs__read-page",
      description: "Read doc page",
      namespace: {
        name: "docs-server",
        aliases: ["docs"],
      },
    },
  ]);

  const byAlias = describeIndexedNamespace(index, "DOCUMENTATION");
  const byNormalizedName = describeIndexedNamespace(index, "docs_server");
  assert.deepEqual(byAlias, byNormalizedName);
  assert.deepEqual(byAlias, {
    name: "docs-server",
    aliases: ["documentation", "docs"],
    description: "Documentation search",
    instructions: "Cite document paths.",
    tools: [
      {
        name: "mcp__docs__search",
        identifier: "mcp__docs__search",
        description: "Search docs",
      },
      {
        name: "mcp__docs__read-page",
        identifier: "mcp__docs__read_page",
        description: "Read doc page",
      },
    ],
  });
  assert.equal(describeIndexedNamespace(index, "missing"), undefined);
});

test("toCodemodeIdentifier and formatToolUsageSignature handle identifiers, refs, and compaction", () => {
  assert.equal(toCodemodeIdentifier("mcp__docs__search"), "mcp__docs__search");
  assert.equal(toCodemodeIdentifier("my-tool"), "my_tool");
  assert.equal(toCodemodeIdentifier("123tool"), "_23tool");
  assert.equal(toCodemodeIdentifier(""), "_");

  assert.equal(formatToolUsageSignature("ping", undefined), "tools.ping()");
  assert.equal(
    formatToolUsageSignature("my-tool", { type: "object", properties: {} }),
    'tools["my-tool"]()',
  );
  assert.equal(
    formatToolUsageSignature("read_file", {
      type: "object",
      properties: {
        path: { type: "string" },
        action: { const: "read" },
      },
      required: ["path"],
    }),
    'tools.read_file({ path, action?:"read" })',
  );
  assert.equal(
    formatToolUsageSignature("123-tool", {
      $ref: "#/$defs/Input",
      $defs: {
        Input: {
          type: "object",
          properties: {
            a: { type: "string" },
            b: { type: "string" },
            c: { type: "string" },
            d: { type: "string" },
            e: { type: "string" },
            f: { type: "string" },
            g: { type: "string" },
          },
          required: ["a", "d"],
        },
      },
    }),
    'tools["123-tool"]({ a, d, … })',
  );
});

test("selectToolsWithinBudget enforces round-robin fairness across namespaces and zero-budget edge cases", () => {
  const alpha: ToolSearchNamespace = { name: "alpha" };
  const beta: ToolSearchNamespace = { name: "beta" };
  const tools = [
    { name: "alpha_big", namespace: alpha, text: "x".repeat(40) },
    { name: "alpha_small", namespace: alpha, text: "x".repeat(8) },
    { name: "beta_small", namespace: beta, text: "x".repeat(8) },
    { name: "beta_medium", namespace: beta, text: "x".repeat(12) },
    { name: "core_tool", text: "x".repeat(8) },
  ];

  const zero = selectToolsWithinBudget(tools, (tool) => tool.text, 0);
  assert.deepEqual(zero.included, []);
  assert.equal(zero.omitted.length, tools.length);

  const negative = selectToolsWithinBudget(tools, (tool) => tool.text, -10);
  assert.deepEqual(negative.included, []);
  assert.equal(negative.omitted.length, tools.length);

  const budgeted = selectToolsWithinBudget(tools, (tool) => tool.text, 9);
  assert.deepEqual(
    budgeted.included.map((tool) => tool.name),
    ["core_tool", "alpha_small", "beta_small", "beta_medium"],
  );
  assert.deepEqual(
    budgeted.omitted.map((tool) => tool.name),
    ["alpha_big"],
  );

  const unlimited = selectToolsWithinBudget(tools, (tool) => tool.text, Number.POSITIVE_INFINITY);
  assert.equal(unlimited.included.length, tools.length);
  assert.deepEqual(unlimited.omitted, []);
});
