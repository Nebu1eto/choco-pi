import assert from "node:assert/strict";
import test from "node:test";
import { ExtensionRunner, type AutocompleteProviderFactory } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import commandFilter from "../profile/extensions/command-filter.ts";
import {
  loadFixtureExtension,
  makeExtensionAPI,
  makeExtensionContext,
  makeExtensionUIContext,
} from "./helpers/host-fixtures.ts";
import { ownPropertyValue } from "./helpers/runtime-load.ts";

const APPLIED_FLAG = "__chocoPiCommandFilterApplied";

function suggestionsOf(provider: AutocompleteProvider) {
  return provider.getSuggestions(["/mod"], 0, 4, { signal: AbortSignal.timeout(5000) });
}

test("hides internal commands from completion without blocking execution", () => {
  const prototype = ExtensionRunner.prototype;
  const originalRegistered = Object.getOwnPropertyDescriptor(prototype, "getRegisteredCommands");
  const originalGetCommand = Object.getOwnPropertyDescriptor(prototype, "getCommand");
  assert.ok(originalRegistered && originalGetCommand);
  const commands = [
    "llama",
    "apex-refresh",
    "codex",
    "synthetic:quotas",
    "lens-health",
    "usage",
  ].map((name) => ({ name, sourceInfo: { path: "test" } }));

  Object.defineProperty(prototype, "getRegisteredCommands", { value: () => commands });
  Reflect.set(prototype, "__chocoPiCommandFilterApplied", false);
  try {
    commandFilter(makeExtensionAPI());

    assert.deepEqual(
      prototype.getRegisteredCommands.call({}).map((command) => command.name),
      ["usage"],
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(prototype, "getCommand")?.value,
      originalGetCommand.value,
    );
  } finally {
    Object.defineProperty(prototype, "getRegisteredCommands", originalRegistered);
    Reflect.deleteProperty(prototype, "__chocoPiCommandFilterApplied");
  }
});

test("hides built-in commands from the editor without blocking execution", async () => {
  const originalApplied = ownPropertyValue(ExtensionRunner.prototype, APPLIED_FLAG);
  Reflect.set(ExtensionRunner.prototype, APPLIED_FLAG, true);
  try {
    const fixture = await loadFixtureExtension(commandFilter);
    const registered = [...fixture.extension.handlers.values()].flat();
    assert.equal(registered.length, 1, "the filter must register a session_start handler");

    let factory: AutocompleteProviderFactory | undefined;
    await fixture.handler("session_start")(
      undefined,
      makeExtensionContext({
        mode: "tui",
        ui: makeExtensionUIContext({
          addAutocompleteProvider: (value) => {
            factory = value;
          },
        }),
      }),
    );
    assert.ok(factory, "a TUI session must receive the wrapper");

    const base: AutocompleteProvider = {
      getSuggestions: () =>
        Promise.resolve({
          items: [
            { value: "model", label: "model" },
            { value: "scoped-models", label: "scoped-models" },
          ],
          prefix: "/mod",
        }),
      applyCompletion: () => ({ lines: ["done"], cursorLine: 0, cursorCol: 0 }),
    };
    const wrapped = factory(base);
    const suggestions = await suggestionsOf(wrapped);
    assert.deepEqual(
      suggestions?.items.map((item) => item.value),
      ["model"],
    );
    assert.deepEqual(
      wrapped.applyCompletion(["/mod"], 0, 4, { value: "model", label: "model" }, "/mod").lines,
      ["done"],
      "completion still delegates",
    );

    const paths: AutocompleteProvider = {
      ...base,
      getSuggestions: () =>
        Promise.resolve({
          items: [{ value: "scoped-models", label: "scoped-models" }],
          prefix: "./scoped",
        }),
    };
    assert.deepEqual(await suggestionsOf(factory(paths)), {
      items: [{ value: "scoped-models", label: "scoped-models" }],
      prefix: "./scoped",
    });
  } finally {
    if (originalApplied === undefined)
      Reflect.deleteProperty(ExtensionRunner.prototype, APPLIED_FLAG);
    else Reflect.set(ExtensionRunner.prototype, APPLIED_FLAG, originalApplied);
  }
});
