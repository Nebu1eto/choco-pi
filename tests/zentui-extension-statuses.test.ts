import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readChocoPiSectionResult } from "@choco-pi/shared/agent-settings";
import { isJsonObject } from "@choco-pi/shared/json";
import { arr, compile, obj, oneOf, str } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { awaitedPromise, hasFunctions } from "./helpers/runtime-load.ts";
import { loadZentuiModule, SKIP_WITHOUT_ZENTUI } from "./zentui-build.ts";

const CONFIG_QUERIES = ["mergeConfig", "getExtensionStatusPlacement"] as const;
const CONFIG_WRITERS = ["saveExtensionStatusPlacement", "clearExtensionStatusPlacement"] as const;

const Segment = obj(
  { key: str(), text: str(), placement: oneOf(["off", "left", "middle", "right"]) },
  { open: true },
);
const SegmentsByPlacement = compile(
  obj({ left: arr(Segment), middle: arr(Segment), right: arr(Segment) }, { open: true }),
);

const SAVED_PLACEMENTS_PATH = [
  "components",
  "footer",
  "styles",
  "starship",
  "extensionStatuses",
  "placements",
] as const;

async function configModule() {
  const module = await loadZentuiModule("config.js");
  assert.ok(
    hasFunctions(module, [...CONFIG_QUERIES, ...CONFIG_WRITERS]),
    "config.js exports the placement API",
  );
  return module;
}

async function collectSegments(statuses: ReadonlyMap<string, string>, config: RuntimeValue) {
  const module = await loadZentuiModule("extension-status.js");
  assert.ok(hasFunctions(module, ["collectExtensionStatusSegments"]));
  const segments = module.collectExtensionStatusSegments(statuses, config);
  assert.ok(SegmentsByPlacement.check(segments), "segments are grouped by placement");
  return segments;
}

function valueAtPath(root: RuntimeValue, keys: readonly string[]): RuntimeValue {
  let current = root;
  for (const key of keys) {
    if (!isJsonObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

const footerStatuses = new Map([
  ["mcp", "MCP: connecting to linear..."],
  ["subagents", "3 running agents"],
]);

async function placementsOf(agentDir: string): Promise<RuntimeValue> {
  const section = await readChocoPiSectionResult(agentDir, "ui");
  if (section.kind !== "ok")
    assert.fail(`settings.json holds no valid ui section: ${section.kind}`);
  return valueAtPath(section.value, SAVED_PLACEMENTS_PATH);
}

test(
  "an off placement drops that status from the footer",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const { mergeConfig, getExtensionStatusPlacement } = await configModule();

    const config = mergeConfig({
      components: {
        footer: {
          styles: {
            starship: {
              extensionStatuses: {
                defaultPlacement: "right",
                placements: { mcp: "off", subagents: "off" },
              },
            },
          },
        },
      },
    });

    assert.equal(getExtensionStatusPlacement(config, "mcp"), "off");
    assert.equal(getExtensionStatusPlacement(config, "subagents"), "off");
    assert.equal(
      getExtensionStatusPlacement(config, "choco-pi-lsp"),
      "right",
      "a status without an override keeps the default placement",
    );

    const segments = await collectSegments(
      new Map([...footerStatuses, ["choco-pi-lsp", "LSP Active"]]),
      config,
    );
    assert.deepEqual(
      segments.right.map((segment) => segment.key),
      ["choco-pi-lsp"],
      "only the statuses left on are rendered",
    );
    assert.deepEqual(segments.left, []);
    assert.deepEqual(segments.middle, []);
  },
);

test(
  "switching a status off and on again leaves no override behind",
  { skip: SKIP_WITHOUT_ZENTUI },
  async () => {
    const {
      getExtensionStatusPlacement,
      saveExtensionStatusPlacement,
      clearExtensionStatusPlacement,
    } = await configModule();
    const agentDir = await mkdtemp(path.join(tmpdir(), "choco-pi-ui-statuses-"));
    try {
      const save = (key: string, placement: string) =>
        awaitedPromise(saveExtensionStatusPlacement(key, placement, agentDir), "save");
      const clear = (key: string) =>
        awaitedPromise(clearExtensionStatusPlacement(key, agentDir), "clear");
      const off = await save("subagents", "off");
      assert.equal(getExtensionStatusPlacement(off, "subagents"), "off");
      assert.deepEqual(await placementsOf(agentDir), { subagents: "off" });

      const on = await clear("subagents");
      assert.equal(
        getExtensionStatusPlacement(on, "subagents"),
        "right",
        "the status follows the default placement again",
      );
      assert.deepEqual(
        await placementsOf(agentDir),
        {},
        "the override is gone from settings.json, not just from the loaded config",
      );

      const moved = await save("mcp", "left");
      assert.equal(getExtensionStatusPlacement(moved, "mcp"), "left");
      await save("subagents", "off");
      await clear("subagents");
      assert.deepEqual(
        await placementsOf(agentDir),
        { mcp: "left" },
        "clearing one status leaves every other override untouched",
      );
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  },
);
