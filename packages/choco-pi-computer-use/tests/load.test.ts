import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as bridge from "../src/bridge.ts";
import { isJsonObject, isString, type JsonObject, type JsonValue } from "../src/json.ts";
import {
  managedBrowserExecutableCandidates,
  platformBackendForRuntime,
} from "../src/platform/index.ts";
import { withRegisteredTools } from "./helpers/registered-tools.ts";

interface ToolSchemaSummary {
  name: string;
  parameters: JsonObject;
}

const expectedTools = [
  ["find_roots", ["text", "app", "bundle_id", "pid", "kind"], []],
  ["observe_ui", ["root", "mode"], []],
  ["search_ui", ["text", "role", "capability", "state_id"], []],
  ["expand_ui", ["ref", "depth", "state_id"], ["ref"]],
  ["inspect_ui", ["ref", "state_id"], ["ref"]],
  ["act_ui", ["state_id", "expect", "actions"], ["actions"]],
  ["read_text", ["ref", "offset", "state_id"], ["ref"]],
  [
    "wait_for",
    ["ref", "scope_ref", "text", "role", "value", "until", "timeout_ms", "state_id"],
    ["state_id"],
  ],
  ["launch_browser", ["url"], []],
  ["navigate_browser", ["url", "state_id"], ["url", "state_id"]],
  ["evaluate_browser", ["state_id", "expression"], ["state_id", "expression"]],
] as const;

function assertPortableSchema(value: JsonValue): void {
  if (Array.isArray(value)) {
    for (const item of value) assertPortableSchema(item);
    return;
  }
  if (!isJsonObject(value)) return;
  assert.equal("prefixItems" in value, false, "tuple-style prefixItems are unsupported");
  assert.equal(Array.isArray(value.items), false, "array-form JSON Schema items are unsupported");
  for (const child of Object.values(value)) {
    if (child !== undefined) assertPortableSchema(child);
  }
}

function toolParameters(definition: ToolDefinition): JsonObject {
  const parameters: unknown = JSON.parse(JSON.stringify(definition.parameters));
  assert.ok(isJsonObject(parameters), `${definition.name} parameters must be a JSON object`);
  return parameters;
}

function stringList(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => isString(item));
}

async function loadRegisteredToolSchemas(): Promise<ToolSchemaSummary[]> {
  return withRegisteredTools((definitions) =>
    definitions.map((definition) => ({
      name: definition.name,
      parameters: toolParameters(definition),
    })),
  );
}

test("extension and bridge load under Node strip-types with intact tool schemas", async () => {
  assert.equal(bridge.ensureComputerUseSetup instanceof Function, true);
  assert.equal(bridge.executeObserve instanceof Function, true);

  const tools = await loadRegisteredToolSchemas();

  assert.deepEqual(
    tools.map((tool) => [
      tool.name,
      Object.keys(isJsonObject(tool.parameters.properties) ? tool.parameters.properties : {}),
      stringList(tool.parameters.required),
    ]),
    expectedTools,
  );
  for (const tool of tools) {
    assert.equal(
      tool.parameters.type,
      "object",
      `${tool.name} parameters must remain an object schema`,
    );
    assertPortableSchema(tool.parameters);
  }

  const actProperties = tools.find((tool) => tool.name === "act_ui")?.parameters.properties;
  const actions = isJsonObject(actProperties) ? actProperties.actions : undefined;
  const actSchema = isJsonObject(actions) ? actions : {};
  const items = isJsonObject(actSchema.items) ? actSchema.items : {};
  assert.equal(
    Array.isArray(items.anyOf) ? items.anyOf.length : undefined,
    8,
    "act_ui must retain all eight action variants with one merged click branch",
  );
});

test("platform backends supply managed browser executable candidates and honor env overrides", () => {
  const darwinChrome =
    platformBackendForRuntime("darwin").managedBrowserExecutableCandidates?.("chrome");
  const winHelium =
    platformBackendForRuntime("win32").managedBrowserExecutableCandidates?.("helium");
  const linuxChrome =
    platformBackendForRuntime("linux").managedBrowserExecutableCandidates?.("chrome");
  assert.ok(darwinChrome?.includes("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
  assert.ok(winHelium?.some((candidate) => candidate.endsWith("helium.exe")));
  assert.ok(linuxChrome?.includes("/usr/bin/google-chrome"));

  const prev = process.env.PI_COMPUTER_USE_CHROME_EXECUTABLE;
  process.env.PI_COMPUTER_USE_CHROME_EXECUTABLE = "./custom-chrome";
  try {
    assert.deepEqual(managedBrowserExecutableCandidates("chrome"), [
      path.resolve("./custom-chrome"),
    ]);
  } finally {
    if (prev === undefined) delete process.env.PI_COMPUTER_USE_CHROME_EXECUTABLE;
    else process.env.PI_COMPUTER_USE_CHROME_EXECUTABLE = prev;
  }
});
