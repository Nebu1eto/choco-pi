import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadExtensionFromFactory } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { registeredCanonicalSearchFrontend } from "../../../choco-pi-web-search/tests/fixtures/registered-canonical-tool.ts";
import { getSearchScope, unifiedSearchCore } from "../../../choco-pi-web-search/index.ts";
import syntheticWebSearchExtension from "./index.ts";

describe("Synthetic web-search registration mode", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let agentDir = "";

  beforeAll(async () => {
    agentDir = await mkdtemp(join(tmpdir(), "synthetic-registration-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterAll(async () => {
    if (originalAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_CODING_AGENT_DIR");
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });

  it("keeps standalone compatibility without registering a canonical adapter", async () => {
    const bus = createEventBus();
    const loaded = await loadExtensionFromFactory(
      syntheticWebSearchExtension,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<standalone-synthetic-search>",
    );

    expect(loaded.tools.has("synthetic_web_search")).toBe(true);
    expect(getSearchScope(bus).adapters.has("synthetic.search")).toBe(false);
  });

  it("keeps the standalone tool without canonical frontend confirmation", async () => {
    const bus = createEventBus();
    await loadExtensionFromFactory(
      unifiedSearchCore,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<unified-search-core>",
    );
    const loaded = await loadExtensionFromFactory(
      syntheticWebSearchExtension,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<canonical-synthetic-search>",
    );

    expect(loaded.tools.has("synthetic_web_search")).toBe(true);
    expect(getSearchScope(bus).adapters.has("synthetic.search")).toBe(false);
  });

  it("suppresses the standalone tool after the full canonical handshake", async () => {
    const bus = createEventBus();
    await loadExtensionFromFactory(
      unifiedSearchCore,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<unified-search-core>",
    );
    await loadExtensionFromFactory(
      registeredCanonicalSearchFrontend,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<canonical-search-frontend>",
    );
    const loaded = await loadExtensionFromFactory(
      syntheticWebSearchExtension,
      process.cwd(),
      bus,
      createExtensionRuntime(),
      "<canonical-synthetic-search>",
    );

    expect(loaded.tools.has("synthetic_web_search")).toBe(false);
    expect(getSearchScope(bus).adapters.has("synthetic.search")).toBe(true);
  });
});
