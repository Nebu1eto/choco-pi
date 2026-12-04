import {
  DefaultResourceLoader,
  SettingsManager,
  type Extension,
  type ExtensionAPI,
  type ExtensionFactory,
  type MessageRenderer,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { makeExtensionAPI } from "../sdk-fixture.ts";

export type LoadedHandler = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];

export interface LoadedExtension {
  pi: ExtensionAPI;
  handlers: Map<string, LoadedHandler>;
  tool: (name: string) => ToolDefinition | undefined;
  tools: () => ToolDefinition[];
  messageRenderer: (customType: string) => MessageRenderer | undefined;
}

export async function loadExtension(
  factory: ExtensionFactory,
  overrides: Partial<ExtensionAPI> = {},
): Promise<LoadedExtension> {
  let activated: ExtensionAPI | undefined;
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    settingsManager: SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (api) => {
        activated = makeExtensionAPI(api, overrides);
        return factory(activated);
      },
    ],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  const [failure] = loaded.errors;
  if (failure) throw new Error(`extension load failed: ${failure.error}`);
  if (!activated) throw new Error("the loader did not activate the extension");
  const handlers = new Map<string, LoadedHandler>();
  for (const extension of loaded.extensions) {
    for (const [name, registered] of extension.handlers) {
      const last = registered.at(-1);
      if (last) handlers.set(name, last);
    }
  }
  const tool = (name: string) => {
    for (const extension of loaded.extensions) {
      const registered = extension.tools.get(name);
      if (registered) return registered.definition;
    }
    return undefined;
  };
  const tools = () =>
    loaded.extensions.flatMap((extension) =>
      [...extension.tools.values()].map((registered) => registered.definition),
    );
  const messageRenderer = (customType: string) =>
    loaded.extensions
      .map((extension) => extension.messageRenderers.get(customType))
      .find((renderer) => renderer !== undefined);
  return { pi: activated, handlers, tool, tools, messageRenderer };
}
